/**
 * Everything Steward knows about "today", computed deterministically. Rituals, /free, the agent's
 * state snapshot and nudges all read from this — the LLM only phrases and judges on top of it.
 */
import { TZDate } from "@date-fns/tz";
import { and, inArray, isNotNull, lte, notInArray } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type Energy, tasks } from "../db/schema.ts";
import { type DayRange, blockedSpans, freeGaps, hhmmToMinute, minuteToHHmm } from "../planning/slots.ts";
import { formatLocalShort, localDate, localToDate } from "../time.ts";
import { type CalendarEvent, eventsForDay, toSpans } from "./calendar.ts";
import { untrusted } from "./guardrails.ts";
import { type Goal, listGoals } from "./goals.ts";
import { type Mode, currentMode } from "./modes.ts";
import { type DayPlan, checkInFor, latestPlan } from "./plans.ts";
import { type Profile, getProfile } from "./profile.ts";
import { type Task, completionsBetween, rankedOpenTasks } from "./tasks.ts";
import { type ActivitySummary, activitySummary, renderActivity } from "./activity.ts";
import { renderSchedule } from "../planning/schedule.ts";
import { paceLine } from "../planning/pace.ts";
import { rhythmLine } from "../planning/rhythm.ts";
import { type LearningItem, learningOverview, listLearningItems, type LearningOverview } from "./learning.ts";

export interface DayContext {
  now: Date;
  tz: string;
  day: string;
  /** Minutes after local midnight. */
  minuteNow: number;
  profile: Profile;
  mode: Mode | null;
  events: CalendarEvent[];
  /** Free gaps (>= 15 min) from now until the end of the waking day. */
  gaps: DayRange[];
  plan: DayPlan | null;
  ranked: Array<Task & { urgency: number }>;
  /** Commitments/tasks due today or overdue. */
  dueNow: Task[];
  /** Things the user is waiting on from others. */
  waitingOn: Task[];
  completedToday: Array<{ title: string; completedAt: Date }>;
  neglectedGoals: Goal[];
  eveningCheckInDone: boolean;
  /** What devices actually saw today (empty until a device reports). */
  activity: ActivitySummary;
  /** Active learning queue (in progress first). */
  learningQueue: LearningItem[];
  learning: LearningOverview;
}

const NEGLECT_DAYS = 7;

export async function buildDayContext(db: DB, now: Date): Promise<DayContext> {
  const profile = await getProfile(db);
  const tz = profile.timezone;
  const day = localDate(now, tz);
  const l = new TZDate(now, tz);
  const minuteNow = l.getHours() * 60 + l.getMinutes();
  const dayStart = localToDate(day, "00:00", tz);
  const endOfToday = localToDate(day, "23:59", tz);

  const [mode, events, plan, ranked, dueNow, waitingOn, completed, goals, evening] = await Promise.all([
    currentMode(db, now),
    eventsForDay(db, day, tz),
    latestPlan(db, day),
    rankedOpenTasks(db, now, tz, 15),
    db
      .select()
      .from(tasks)
      .where(and(notInArray(tasks.status, ["done", "dropped", "waiting"]), isNotNull(tasks.dueAt), lte(tasks.dueAt, endOfToday))),
    db.select().from(tasks).where(inArray(tasks.status, ["waiting"])),
    completionsBetween(db, dayStart, new Date(dayStart.getTime() + 26 * 3_600_000)),
    listGoals(db, ["active"]),
    checkInFor(db, day, "evening"),
  ]);

  // Waking hours; a bedtime at/after midnight (e.g. 00:30) means "until the end of the day".
  const wake = hhmmToMinute(profile.settings.wakeTime);
  const sleep = hhmmToMinute(profile.settings.sleepTime);
  const range: DayRange = { start: wake, end: sleep > wake ? sleep : 24 * 60 };
  const spans = blockedSpans([], toSpans(events, day, tz));
  const neglectCutoff = now.getTime() - NEGLECT_DAYS * 86_400_000;
  const [learningQueue, learning] = await Promise.all([listLearningItems(db, { limit: 20 }), learningOverview(db, now)]);
  const activity = await activitySummary(db, {
    day,
    tz,
    now,
    wake: profile.settings.wakeTime,
    sleep: profile.settings.sleepTime,
    events,
  });

  return {
    now,
    tz,
    day,
    minuteNow,
    profile,
    mode,
    events,
    gaps: freeGaps(spans, range, minuteNow, 15),
    plan,
    ranked,
    dueNow,
    waitingOn,
    completedToday: completed.map((c) => ({ title: c.title, completedAt: c.completedAt })),
    neglectedGoals: goals.filter((g) => !g.lastTouchedAt || g.lastTouchedAt.getTime() < neglectCutoff),
    eveningCheckInDone: Boolean(evening),
    activity,
    learningQueue,
    learning,
  };
}

// ---------- /free: deterministic options ----------
export type FreeOption =
  | { kind: "task"; task: Task; minutes: number; reason: string }
  | { kind: "learn"; item: LearningItem; minutes: number; reason: string }
  | { kind: "goal"; goal: Goal; minutes: number; reason: string }
  | { kind: "rest"; minutes: number; reason: string };

const ENERGY_RANK: Record<Energy, number> = { low: 0, medium: 1, high: 2 };

/**
 * Up to three options for a window of free time: the best-fitting task, time on a neglected goal,
 * and intentional rest. Rest is always offered: breaks are a legitimate choice, not a failure.
 */
export function freeOptions(ctx: DayContext, minutes: number, energy: Energy = "medium"): FreeOption[] {
  const options: FreeOption[] = [];
  const fits = ctx.ranked.filter((t) => {
    if (t.status === "waiting") return false;
    const est = t.estMin ?? 30;
    if (est > minutes) return false;
    const need = t.energy ? ENERGY_RANK[t.energy] : est > 45 ? 1 : 0;
    return need <= ENERGY_RANK[energy];
  });
  const task = fits[0];
  if (task) {
    const due = task.dueAt ? ` (due ${formatLocalShort(task.dueAt, ctx.tz)})` : "";
    options.push({
      kind: "task",
      task,
      minutes: Math.min(task.estMin ?? 30, minutes),
      reason: task.kind === "commitment" ? `a promise${task.person ? ` to ${task.person}` : ""}${due}` : `top of your list${due}`,
    });
  }
  // Learning beats a generic goal nudge when something is queued: the next step is already chosen.
  const learn = ctx.learningQueue.find((i) => i.status === "in_progress") ?? ctx.learningQueue.find((i) => !i.estMin || i.estMin <= minutes + 10);
  if (learn && minutes >= 15) {
    const fits = !learn.estMin || learn.estMin <= minutes;
    options.push({
      kind: "learn",
      item: learn,
      minutes: Math.min(learn.estMin ?? minutes, minutes),
      reason: learn.status === "in_progress" ? "pick up where you left off" : fits ? "next in your learning queue" : `first ${minutes} min of it`,
    });
  }
  const goal = ctx.neglectedGoals[0];
  if (!learn && goal && minutes >= 20 && energy !== "low") {
    const days = goal.lastTouchedAt ? Math.floor((ctx.now.getTime() - goal.lastTouchedAt.getTime()) / 86_400_000) : null;
    options.push({
      kind: "goal",
      goal,
      minutes: Math.min(minutes, 45),
      reason: days === null ? "you haven't started on it yet" : `untouched for ${days} days`,
    });
  }
  options.push({
    kind: "rest",
    minutes: Math.min(minutes, energy === "low" ? 30 : 20),
    reason: energy === "low" ? "you said energy is low; a real break pays off" : "a deliberate break, guilt-free",
  });
  return options.slice(0, 3);
}

/** Compact, LLM-friendly rendering of the day (also used in the state snapshot). */
export function renderDay(ctx: DayContext, opts: { short?: boolean } = {}): string {
  const tz = ctx.tz;
  const hm = (d: Date) => minuteToHHmm(new TZDate(d, tz).getHours() * 60 + new TZDate(d, tz).getMinutes());
  const lines: string[] = [];
  // Event titles come from other people's invites: treat them as untrusted data.
  const cal = ctx.events.length
    ? ctx.events
        .map((e) => `• ${e.allDay ? "all day" : `${hm(e.start)}-${hm(e.end)}`} ${(e.summary ?? "(busy)").slice(0, 120)}${e.busy ? "" : " [free]"}`)
        .join("\n")
    : "• nothing scheduled";
  lines.push(`Calendar today (${ctx.day}):`, ctx.events.length ? untrusted("calendar", cal) : cal);
  lines.push(`Free from now: ${ctx.gaps.map((g) => `${minuteToHHmm(g.start)}-${minuteToHHmm(g.end)}`).join(", ") || "none"}`);
  if (ctx.plan) {
    lines.push(`Today's plan (v${ctx.plan.version}): ${ctx.plan.priorities.map((p, i) => `${i + 1}. ${p.title}`).join("  ") || "-"}`);
    const s = ctx.plan.schedule;
    if (s) {
      const rest = renderSchedule({ blocks: s.blocks.filter((b) => b.end > ctx.minuteNow), unscheduled: s.unscheduled });
      const byType = (s.pace.byType ?? []).slice(0, 2).map(paceLine);
      const pace = s.pace.samples >= 3 ? [`tasks take ${s.pace.multiplier}× their estimates`, ...byType].join(", ") : "pace not learned yet";
      const rhythm = s.rhythm ? `; ${rhythmLine(s.rhythm)}` : "";
      lines.push(`Timetable (${pace}; best focus hours ${s.energy.bestHours}${s.energy.source === "default" ? ", assumed" : ""}${rhythm}):\n${rest || "• nothing left today"}`);
    }
  } else {
    lines.push("Today's plan: not made yet");
  }
  lines.push(`Done today: ${ctx.completedToday.map((c) => c.title).join("; ") || "nothing yet"}`);
  if (!opts.short) {
    if (ctx.dueNow.length) lines.push(`Due today/overdue: ${ctx.dueNow.map((t) => t.title).join("; ")}`);
    if (ctx.waitingOn.length) lines.push(`Waiting on others: ${ctx.waitingOn.map((t) => `${t.title}${t.person ? ` (${t.person})` : ""}`).join("; ")}`);
    if (ctx.neglectedGoals.length) lines.push(`Goals untouched 7+ days: ${ctx.neglectedGoals.map((g) => g.title).join("; ")}`);
  }
  lines.push(renderActivity(ctx.activity));
  const l = ctx.learning;
  if (l.tracks.length) {
    const next = ctx.learningQueue[0];
    lines.push(
      `Learning: ${l.tracks.map((t) => `${t.title} (${t.roadmap.filter((m) => m.done).length}/${t.roadmap.length} milestones, ${t.queued} queued)`).join("; ")}${next ? ` · next: "${next.title}"${next.estMin ? ` ${next.estMin}m` : ""}` : ""}${l.awaitingTakeaway.length ? ` · awaiting takeaway: ${l.awaitingTakeaway.map((i) => `"${i.title}"`).join(", ")}` : ""}`,
    );
  }
  return lines.join("\n");
}
