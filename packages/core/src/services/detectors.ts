/**
 * Deterministic detectors: turn the current state into matter candidates. No LLM here.
 * Evidence holds only *material* fields, so a matter re-notifies only when something real changed.
 */
import { and, eq, inArray, isNotNull, lte, notInArray, or } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type MatterImpact, reminders, tasks } from "../db/schema.ts";
import { formatLocalShort } from "../time.ts";
import type { MatterCandidate } from "./matters.ts";
import type { DayContext } from "./today.ts";
import { minuteToHHmm } from "../planning/slots.ts";
import { CATEGORIES, isCategory } from "../planning/categories.ts";
import { recentUnplannedLeisure } from "./activity.ts";
import { deadlineRisks, riskSummary } from "./outlook.ts";
import { keepInTouchCandidates, meetingPrepCandidates, touchFromCalendar } from "./people.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const DETECTOR_TYPES = ["due_soon", "follow_up", "free_gap", "plan_slipping", "goal_neglected", "drift", "learning_stalled", "deadline_risk", "keep_in_touch", "meeting_prep"] as const;
/**
 * Every matter type the user can mute or see. `heartbeat` (brain/src/heartbeat.ts) is created by the
 * reflective heartbeat, not by detectMatters, so it stays out of DETECTOR_TYPES (resolveMissing would close it).
 * `app_event` (services/apps.ts) comes from connected apps' MCP Events, for the same reason.
 */
export const MATTER_TYPES = [...DETECTOR_TYPES, "heartbeat", "app_event"] as const;
export const DRIFT_WINDOW_MIN = 75;
export const DRIFT_THRESHOLD_MIN = 45;

export async function detectMatters(db: DB, ctx: DayContext): Promise<MatterCandidate[]> {
  const { now, tz } = ctx;
  const out: MatterCandidate[] = [];

  // 1. Promises and important tasks coming due (commitments get a longer lead time).
  const soon = await db
    .select()
    .from(tasks)
    .where(
      and(
        notInArray(tasks.status, ["done", "dropped", "waiting"]),
        isNotNull(tasks.dueAt),
        lte(tasks.dueAt, new Date(now.getTime() + 36 * HOUR)),
        or(eq(tasks.kind, "commitment"), inArray(tasks.priority, [1, 2]), lte(tasks.dueAt, new Date(now.getTime() + 6 * HOUR))),
      ),
    );
  // A pending reminder linked to the task already covers it: no second nudge.
  const reminded = soon.length
    ? new Set(
        (await db.select({ taskId: reminders.taskId }).from(reminders).where(and(eq(reminders.status, "pending"), inArray(reminders.taskId, soon.map((t) => t.id))))).map((r) => r.taskId),
      )
    : new Set<string | null>();
  for (const t of soon) {
    if (t.snoozedUntil && t.snoozedUntil > now) continue;
    if (reminded.has(t.id)) continue;
    const until = t.dueAt!.getTime() - now.getTime();
    const lead = t.kind === "commitment" ? 36 * HOUR : 24 * HOUR;
    if (until > lead) continue;
    const impact: MatterImpact = until < 6 * HOUR ? "high" : until < DAY ? "medium" : "low";
    out.push({
      key: `due_soon:${t.id}`,
      type: "due_soon",
      impact,
      deadline: t.dueAt,
      taskId: t.id,
      // Overdue is a material change; so is the deadline moving.
      evidence: { due: t.dueAt, overdue: until < 0, status: t.status, title: t.title },
      summary: `${t.kind === "commitment" ? `Promise${t.person ? ` to ${t.person}` : ""}` : "Task"} "${t.title}" ${until < 0 ? "is overdue" : `is due ${formatLocalShort(t.dueAt!, tz)}`}`,
    });
  }

  // 2. Things the user is waiting on: chase at most weekly.
  for (const t of ctx.waitingOn) {
    const days = Math.floor((now.getTime() - t.updatedAt.getTime()) / DAY);
    if (days < 3) continue;
    out.push({
      key: `follow_up:${t.id}`,
      type: "follow_up",
      impact: t.dueAt && t.dueAt < now ? "medium" : "low",
      deadline: t.dueAt,
      taskId: t.id,
      evidence: { week: Math.floor(days / 7), due: t.dueAt, status: t.status },
      summary: `Waiting ${days} days on "${t.title}"${t.person ? ` from ${t.person}` : ""}`,
    });
  }

  // 3. A sizeable free gap is about to start, there's unfinished planned work, and no mode is set.
  const plannedLeft = (ctx.plan?.priorities ?? []).filter((p) => !ctx.completedToday.some((c) => c.title === p.title)).length;
  const gap = ctx.gaps.find((g) => g.start >= ctx.minuteNow && g.start - ctx.minuteNow <= 15 && g.end - g.start >= 45);
  if (gap && !ctx.mode && plannedLeft > 0) {
    out.push({
      key: `free_gap:${ctx.day}:${gap.start}`,
      type: "free_gap",
      impact: "low",
      deadline: null,
      evidence: { start: gap.start, end: gap.end, plannedLeft },
      summary: `Free ${minuteToHHmm(gap.start)}-${minuteToHHmm(gap.end)} with ${plannedLeft} planned item${plannedLeft > 1 ? "s" : ""} left`,
    });
  }

  // 4. Mid-afternoon and none of today's priorities are done: offer a rescue plan (once a day).
  if (ctx.plan && ctx.plan.priorities.length && ctx.minuteNow >= 15 * 60 && ctx.minuteNow < 18 * 60) {
    const done = ctx.plan.priorities.filter((p) => ctx.completedToday.some((c) => c.title === p.title)).length;
    if (done === 0 && !ctx.mode) {
      out.push({
        key: `plan_slipping:${ctx.day}`,
        type: "plan_slipping",
        impact: "low",
        deadline: null,
        evidence: { day: ctx.day, done },
        summary: `It's afternoon and none of today's ${ctx.plan.priorities.length} priorities are done`,
      });
    }
  }

  // 4b. The timetable was reshuffled because a block slipped: tell the user once per reshuffle.
  const plan = ctx.plan;
  if (plan?.rationale?.startsWith("auto-reshuffle:") && plan.schedule && now.getTime() - plan.createdAt.getTime() < 2 * HOUR) {
    const title = plan.rationale.match(/"(.+)"/)?.[1] ?? "a planned block";
    const moved = plan.schedule.blocks.find((b) => b.title === title);
    const dropped = plan.schedule.unscheduled.map((u) => u.title);
    out.push({
      key: `plan_slipping:${ctx.day}:v${plan.version}`,
      type: "plan_slipping",
      impact: "low",
      deadline: null,
      evidence: { day: ctx.day, version: plan.version },
      summary: `"${title}" slipped, so the rest of today was reshuffled: ${moved ? `it's now ${minuteToHHmm(moved.start)}–${minuteToHHmm(moved.end)}` : "it no longer fits today"}${dropped.length ? `; doesn't fit today: ${dropped.join(", ")}` : ""}`,
    });
  }

  // 5. Goals untouched for 10+ days: at most once a week per goal.
  for (const g of ctx.neglectedGoals) {
    const since = g.lastTouchedAt ?? g.createdAt;
    const days = Math.floor((now.getTime() - since.getTime()) / DAY);
    if (days < 10) continue;
    out.push({
      key: `goal_neglected:${g.id}`,
      type: "goal_neglected",
      impact: "low",
      deadline: null,
      evidence: { week: Math.floor(days / 7) },
      summary: `Goal "${g.title}" untouched for ${days} days`,
    });
  }
  // 6. Drift: lots of unplanned leisure recently while planned work is waiting. Never during a
  //    declared break/off/sleep (that time doesn't count at all), never on a day with nothing planned.
  const pending = plannedLeft + ctx.dueNow.length;
  const waking = ctx.minuteNow >= hhmm(ctx.profile.settings.wakeTime) && ctx.minuteNow < hhmm(ctx.profile.settings.sleepTime);
  if (!ctx.mode && pending > 0 && waking) {
    const recent = await recentUnplannedLeisure(db, now, DRIFT_WINDOW_MIN);
    if (recent.minutes >= DRIFT_THRESHOLD_MIN) {
      const what = isCategory(recent.topCategory) ? CATEGORIES[recent.topCategory].label.toLowerCase() : "leisure";
      out.push({
        key: `drift:${ctx.day}:${Math.floor(ctx.minuteNow / 180)}`, // at most once per 3-hour window
        type: "drift",
        impact: "low",
        deadline: null,
        evidence: { window: Math.floor(ctx.minuteNow / 180) },
        summary: `About ${recent.minutes} min of ${what} in the last ${DRIFT_WINDOW_MIN} min, with ${pending} planned item${pending > 1 ? "s" : ""} waiting`,
      });
    }
  }
  // 7. A learning track with a queue but no progress for a week: offer one small step (weekly at most).
  for (const t of ctx.learning.tracks) {
    if (t.queued === 0) continue;
    const since = t.lastProgressAt ?? t.createdAt;
    const days = Math.floor((now.getTime() - since.getTime()) / DAY);
    if (days < 7) continue;
    out.push({
      key: `learning_stalled:${t.id}`,
      type: "learning_stalled",
      impact: "low",
      deadline: null,
      evidence: { week: Math.floor(days / 7) },
      summary: `Learning track "${t.title}" hasn't moved in ${days} days`,
    });
  }
  // 8. Deadline risk: remaining work vs free time before the deadline (earliest deadline first, in code).
  //    Evidence is only task, status and due date, so it speaks again only when one of those changes.
  for (const r of await deadlineRisks(db, ctx)) {
    if (r.status === "on_track") continue;
    const until = r.due.getTime() - now.getTime();
    const impact: MatterImpact = r.status === "wont_fit" ? (until < 6 * HOUR ? "high" : "medium") : until < DAY ? "medium" : "low";
    out.push({
      key: `deadline_risk:${r.taskId}`,
      type: "deadline_risk",
      impact,
      deadline: r.due,
      taskId: r.taskId,
      evidence: { task: r.taskId, status: r.status, due: r.due },
      summary: riskSummary(r, tz),
    });
  }
  // 9. People (services/people.ts): past meetings count as contact first, then keep-in-touch cadences
  //    and birthdays (evidence: person, when it fell due, bucket / date), then briefs before meetings
  //    with other people (evidence: event id + start; deadline = start).
  await touchFromCalendar(db, now);
  out.push(...(await keepInTouchCandidates(db, ctx)), ...(await meetingPrepCandidates(db, ctx)));
  return out;
}

const hhmm = (s: string) => {
  const [h, m] = s.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};
