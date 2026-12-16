/**
 * Daily rituals: morning brief and evening check-out.
 * Inputs are computed deterministically (buildDayContext); Claude judges priorities and writes the
 * message. If the LLM is unavailable or today's budget is spent, a plain deterministic version is
 * sent instead: the ritual never silently disappears.
 *
 * Structure adapted from Dex's daily-plan / daily-review skills (MIT): day shape, exactly three
 * focus items, a short heads-up, then plan-vs-actual in the evening.
 */
import {
  type DayContext,
  type PlanPriority,
  buildDayContext,
  checkInFor,
  currentWeekPriorities,
  formatLocal,
  formatLocalShort,
  localDate,
  renderDay,
  savePlan,
  shortId,
  type DayPlan,
  attachSchedule,
  buildSchedule,
  energyProfile,
  learnedPace,
  learnedRhythm,
  minuteToHHmm,
  workEndFrom,
  renderSchedule,
  getOutlook,
  overcommitLines,
  tentativeDayFor,
} from "@steward/core";
import { z } from "zod";
import { memoryBlock } from "./context.ts";
import { type LlmDeps, structured } from "./llm.ts";
import { ROUTES } from "./models.ts";
import { missedRemindersNote } from "./reminders.ts";

export interface RitualResult {
  text: string;
  /** True when the LLM path failed and the deterministic fallback was used. */
  fallback: boolean;
  priorities?: PlanPriority[];
}

const STYLE = `Write for Telegram: plain text, no markdown headers, "•" for bullets, warm and direct, under 120 words. Use absolute dates/days, never "tomorrow" unless verified. Never invent events or tasks that are not in the data.`;

function taskLines(ctx: DayContext): string {
  return ctx.ranked
    .map((t) => {
      const due = t.dueAt ? ` · due ${formatLocalShort(t.dueAt, ctx.tz)}` : "";
      const est = t.estMin ? ` · ${t.estMin}m` : "";
      return `• [${shortId(t.id)}] ${t.title} · ${t.kind}${due}${est}${t.energy ? ` · ${t.energy} energy` : ""}${t.person ? ` · ${t.person}` : ""}`;
    })
    .join("\n");
}

// ---------- Morning brief ----------
const BriefSchema = z.object({
  day_shape: z.enum(["open", "moderate", "stacked"]),
  priorities: z
    .array(z.object({ task_id: z.string().nullable(), title: z.string(), why: z.string() }))
    .min(1)
    .max(3),
  message: z.string(),
});

/**
 * Build and save the timetable for a fresh plan, and the lines to append to the message. When today's work
 * doesn't fit, the overcommitment guard says where the tentative week puts each item (code-built numbers).
 */
async function timetableFor(deps: LlmDeps, ctx: DayContext, plan: DayPlan): Promise<string> {
  const schedule = await buildSchedule(deps.db, { ...ctx, plan });
  await attachSchedule(deps.db, plan.id, schedule);
  let guard = "";
  if (schedule.unscheduled.length) {
    try {
      const outlook = await getOutlook(deps.db, { ...ctx, plan: { ...plan, schedule } });
      const due = new Map([...ctx.ranked, ...ctx.dueNow].filter((t) => t.dueAt).map((t) => [t.id, localDate(t.dueAt!, ctx.tz)]));
      const day = (u: { key: string; title: string }) => tentativeDayFor(outlook, u);
      guard = overcommitLines(schedule, day, (u) => (due.get(u.key) ?? "9999") < (day(u) ?? ""));
    } catch {
      guard = ""; // the plain "Doesn't fit today" line below still says it
    }
  }
  const table = renderSchedule(guard ? { blocks: schedule.blocks, unscheduled: [] } : schedule, ctx.minuteNow);
  const body = [table, guard].filter(Boolean).join("\n");
  return body ? `\n\nYour day:\n${body}` : "";
}

export async function morningBrief(deps: LlmDeps, now = (deps.now ?? (() => new Date()))()): Promise<RitualResult> {
  const ctx = await buildDayContext(deps.db, now);
  const [pace, energy, rhythm] = await Promise.all([learnedPace(deps.db, now), energyProfile(deps.db, ctx.profile, now), learnedRhythm(deps.db, ctx.profile, now)]);
  // Free time within their working day (until their usual end, learned or set), not until bedtime.
  const workEnd = workEndFrom(rhythm, ctx.profile.settings, ctx.minuteNow);
  const endMin = workEnd.minute;
  const freeMin = ctx.gaps.reduce((n, g) => n + Math.max(0, Math.min(g.end, endMin) - g.start), 0);
  const tag = (s: string) => (s === "default" ? "assumed" : s === "override" ? "their setting" : s === "calendar" ? "from their calendar" : "learned");
  const byType = (pace.buckets ?? [])
    .filter((b) => Math.abs(b.multiplier - pace.multiplier) >= 0.15)
    .slice(0, 2)
    .map((b) => `${b.label} ${b.multiplier}×`);
  const capacity = `Free time left today: ${Math.floor(freeMin / 60)}h ${freeMin % 60}m until ~${minuteToHHmm(endMin)} (their usual end of work, ${tag(workEnd.source)}), before buffers and a ${rhythm.lunch.minutes}-min lunch around ${minuteToHHmm(rhythm.lunch.start)} (${tag(rhythm.lunch.source)}). ${
    pace.samples >= 3 ? `The user's tasks take about ${pace.multiplier}× their estimates (learned from ${pace.samples} tasks)${byType.length ? ` (by type of work: ${byType.join(", ")})` : ""}: plan for that.` : "Their pace isn't learned yet: be conservative."
  } Best focus hours: ${energy.bestHours}${energy.source === "default" ? " (assumed)" : ""}.`;
  const yesterday = localDate(new Date(now.getTime() - 86_400_000), ctx.tz);
  const lastEvening = await checkInFor(deps.db, yesterday, "evening");
  const weekly = await currentWeekPriorities(deps.db, now);

  try {
    const out = await structured(deps, {
      route: ROUTES.plan,
      routeName: "morning_brief",
      system: `You are Steward, the user's chief of staff, writing their morning brief.
Decide the day's shape (open / moderate / stacked) from the calendar, then pick at most 3 priorities that genuinely fit the free time at the user's real pace (a timetable is built from them afterwards and appended to your message, so don't list times yourself): overdue items and promises to people first, then high-urgency tasks, then one step on a neglected goal if there is room. A stacked day gets fewer priorities. Use task ids from the list when a priority is an existing task (task_id = the id in brackets), else null.
The message: one line on the day's shape, the priorities as bullets with a few words of why, then a heads-up only if something needs it (back-to-back meetings, a promise due with no time for it, waiting-on items to chase). End by inviting a 👍 or changes.
${STYLE}`,
      user: `${await memoryBlock(deps.db, ctx.profile)}

Now: ${formatLocal(now, ctx.tz)} (${ctx.tz})
${renderDay(ctx)}

${capacity}

Open tasks by urgency:
${taskLines(ctx) || "• none"}
${lastEvening?.text ? `\nLast evening's check-out notes: ${lastEvening.text}` : ""}${weekly.length ? `\nThis week's agreed priorities (steer today toward them): ${weekly.map((w) => w.title).join("; ")}` : ""}`,
      schema: BriefSchema,
    });
    const valid = new Set(ctx.ranked.map((t) => shortId(t.id)));
    const priorities: PlanPriority[] = out.priorities.map((p) => {
      const match = p.task_id ? ctx.ranked.find((t) => shortId(t.id) === p.task_id!.slice(0, 8)) : undefined;
      return { taskId: match && valid.has(shortId(match.id)) ? match.id : undefined, title: p.title, why: p.why };
    });
    const plan = await savePlan(deps.db, ctx.day, { priorities, rationale: `morning brief (${out.day_shape} day)` });
    return { text: out.message + (await timetableFor(deps, ctx, plan)) + (await missedRemindersNote(deps, ctx.now, ctx.tz)), fallback: false, priorities };
  } catch {
    return deterministicBrief(deps, ctx);
  }
}

async function deterministicBrief(deps: LlmDeps, ctx: DayContext): Promise<RitualResult> {
  const priorities: PlanPriority[] = ctx.ranked.slice(0, 3).map((t) => ({ taskId: t.id, title: t.title, why: "top by urgency" }));
  const plan = priorities.length ? await savePlan(deps.db, ctx.day, { priorities, rationale: "deterministic fallback brief" }) : null;
  const events = ctx.events.length ? `${ctx.events.length} event${ctx.events.length > 1 ? "s" : ""} on the calendar.` : "Calendar is clear.";
  const lines = [`Good morning. ${events}`];
  if (priorities.length) lines.push("Suggested focus:", ...priorities.map((p) => `• ${p.title}`));
  else lines.push("No open tasks. A good day to move a goal forward.");
  if (ctx.dueNow.length) lines.push(`Due today: ${ctx.dueNow.map((t) => t.title).join("; ")}`);
  lines.push("(Simple brief today: smart replies are paused.)");
  const table = plan ? await timetableFor(deps, ctx, plan) : "";
  return { text: lines.join("\n") + table + (await missedRemindersNote(deps, ctx.now, ctx.tz)), fallback: true, priorities };
}

// ---------- Evening check-out ----------
const CheckoutSchema = z.object({ message: z.string() });

export async function eveningCheckout(deps: LlmDeps, now = (deps.now ?? (() => new Date()))()): Promise<RitualResult> {
  const ctx = await buildDayContext(deps.db, now);
  try {
    const out = await structured(deps, {
      route: ROUTES.plan,
      routeName: "evening_checkout",
      system: `You are Steward, the user's chief of staff, opening a 2-minute evening check-out.
Compare the plan with what actually got done, without judgement: celebrate what got done, name what didn't in neutral words. Ask at most two short questions: what happened with the unfinished priorities (only if any) and how their energy was today (1-5). If the activity data shows a long untracked period, ask in a few words what happened then (one period only). Leisure during declared breaks is intentional and fine; mention unplanned leisure only neutrally, if at all. Mention one item worth carrying to the next day if obvious. Rest days and breaks are fine; never guilt-trip.
${STYLE}`,
      user: `${await memoryBlock(deps.db, ctx.profile)}

Now: ${formatLocal(now, ctx.tz)} (${ctx.tz})
${renderDay(ctx)}`,
      schema: CheckoutSchema,
    });
    return { text: out.message, fallback: false };
  } catch {
    const done = ctx.completedToday.length;
    const planned = ctx.plan?.priorities.map((p) => p.title) ?? [];
    const lines = [`Evening check-out. You finished ${done} thing${done === 1 ? "" : "s"} today${done ? " 👏" : ""}.`];
    if (planned.length) lines.push(`Planned: ${planned.join("; ")}`);
    lines.push("How was your energy today (1-5), and anything to carry over?");
    return { text: lines.join("\n"), fallback: true };
  }
}
