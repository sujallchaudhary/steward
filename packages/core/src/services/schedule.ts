/**
 * Smarter scheduling: turn today's plan into a realistic timetable, using what Steward has learned:
 *  - pace: how long the user's tasks really take vs. their estimates (from focus sessions)
 *  - energy: when they do focused work (from tracked activity), else a default curve from wake time
 * The LLM chooses priorities; everything here is deterministic.
 */
import { TZDate } from "@date-fns/tz";
import { and, eq, gte, inArray, isNotNull, isNull, like, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type Energy, type StoredSchedule, activityBlocks, dayPlans, modes, schedulePins, tasks } from "../db/schema.ts";
import { CATEGORIES } from "../planning/categories.ts";
import { type PinnedItem, type ScheduleItem, buildDaySchedule, renderSchedule } from "../planning/schedule.ts";
import { SLOT_MINUTES, blockedSpans, hhmmToMinute, minuteToHHmm, snapUp } from "../planning/slots.ts";
import { localDate } from "../time.ts";
import { toSpans } from "./calendar.ts";
import { type DayPlan, savePlan } from "./plans.ts";
import type { Profile } from "./profile.ts";
import type { Task } from "./tasks.ts";
import type { DayContext } from "./today.ts";

const DAY = 86_400_000;
const DEFAULT_MINUTES: Record<Task["kind"], number> = { task: 45, commitment: 30, follow_up: 15 };
const LEARNING_MINUTES = 30;
const MAX_AUTO_RESHUFFLES = 3;

// ---------- Pace ----------
export interface Pace {
  /** Actual ÷ estimated time (1 = estimates are right; 1.4 = things take 40% longer). */
  multiplier: number;
  samples: number;
}

/**
 * Learned from tasks finished in the last 60 days that had an estimate and focus sessions on them.
 * Needs 3+ samples; the median keeps one marathon session from skewing it.
 */
export async function learnedPace(db: DB, now: Date): Promise<Pace> {
  const since = new Date(now.getTime() - 60 * DAY);
  const rows = await db
    .select({
      taskId: tasks.id,
      est: tasks.estMin,
      minutes: sql<number>`sum(least(240, extract(epoch from (coalesce(${modes.endedAt}, ${modes.until}, ${modes.startedAt}) - ${modes.startedAt})) / 60))::float8`,
    })
    .from(tasks)
    .innerJoin(modes, and(eq(modes.taskId, tasks.id), eq(modes.kind, "focus")))
    .where(and(eq(tasks.status, "done"), isNotNull(tasks.estMin), gte(tasks.completedAt, since)))
    .groupBy(tasks.id, tasks.estMin);
  const ratios = rows
    .filter((r) => r.est && r.est > 0 && r.minutes >= 5)
    .map((r) => r.minutes / r.est!)
    .sort((a, b) => a - b);
  if (ratios.length < 3) return { multiplier: 1, samples: ratios.length };
  const mid = Math.floor(ratios.length / 2);
  const median = ratios.length % 2 ? ratios[mid]! : (ratios[mid - 1]! + ratios[mid]!) / 2;
  return { multiplier: Math.round(Math.min(2.5, Math.max(0.6, median)) * 100) / 100, samples: ratios.length };
}

/** Planned minutes for a task: its estimate (or a default by kind) × pace, on the 15-minute grid. */
export function plannedMinutes(task: Pick<Task, "estMin" | "kind"> | null, pace: Pace, fallback = 45): number {
  const base = task?.estMin ?? (task ? DEFAULT_MINUTES[task.kind] : fallback);
  return Math.min(240, Math.max(SLOT_MINUTES, snapUp(base * pace.multiplier)));
}

// ---------- Energy ----------
export interface EnergyProfile {
  at: (minute: number) => Energy;
  source: "learned" | "default";
  bestHours: string;
}

const PRODUCTIVE = Object.entries(CATEGORIES)
  .filter(([, c]) => c.kind === "productive")
  .map(([k]) => k);

/** A reasonable curve before there's data: sharp 1–4 hours after waking, a post-lunch dip, quiet late evening. */
export function defaultEnergy(profile: Pick<Profile, "settings">): EnergyProfile {
  const wake = hhmmToMinute(profile.settings.wakeTime);
  const peak: [number, number] = [wake + 60, Math.min(wake + 240, 13 * 60)];
  return {
    at: (m) => (m >= peak[0] && m < peak[1] ? "high" : (m >= 13 * 60 && m < 15 * 60) || m >= 20 * 60 || m < wake + 30 ? "low" : "medium"),
    source: "default",
    bestHours: `${minuteToHHmm(peak[0])}–${minuteToHHmm(peak[1])}`,
  };
}

/**
 * When the user actually does focused work (deep work, learning, exercise), by local hour, over
 * the last 4 weeks of tracked activity. Needs 5+ days and 10+ hours of it; otherwise the default.
 */
export async function energyProfile(db: DB, profile: Pick<Profile, "settings" | "timezone">, now: Date): Promise<EnergyProfile> {
  const since = new Date(now.getTime() - 28 * DAY);
  const tz = profile.timezone;
  const where = and(gte(activityBlocks.start, since), inArray(activityBlocks.category, PRODUCTIVE));
  const [byHour, [totals]] = await Promise.all([
    db
      .select({ hour: sql<number>`extract(hour from ${activityBlocks.start} at time zone ${tz}::text)::int`, seconds: sql<number>`sum(${activityBlocks.seconds})::float8` })
      .from(activityBlocks)
      .where(where)
      .groupBy(sql`1`),
    db
      .select({ days: sql<number>`count(distinct (${activityBlocks.start} at time zone ${tz}::text)::date)::int`, seconds: sql<number>`coalesce(sum(${activityBlocks.seconds}), 0)::float8` })
      .from(activityBlocks)
      .where(where),
  ]);
  if (!totals || totals.days < 5 || totals.seconds < 10 * 3600) return defaultEnergy(profile);
  const perHour = new Map(byHour.map((r) => [r.hour, r.seconds]));
  const max = Math.max(...perHour.values());
  const level = (h: number): Energy => {
    const share = (perHour.get(h) ?? 0) / max;
    return share >= 0.66 ? "high" : share >= 0.33 ? "medium" : "low";
  };
  const high = [...Array(24).keys()].filter((h) => level(h) === "high");
  // The longest run of high-energy hours, for "your best hours are …".
  let best: [number, number] = [high[0] ?? 9, (high[0] ?? 9) + 1];
  for (let i = 0; i < high.length; ) {
    let j = i;
    while (j + 1 < high.length && high[j + 1] === high[j]! + 1) j++;
    if (high[j]! + 1 - high[i]! > best[1] - best[0]) best = [high[i]!, high[j]! + 1];
    i = j + 1;
  }
  return { at: (m) => level(Math.floor(m / 60) % 24), source: "learned", bestHours: `${minuteToHHmm(best[0] * 60)}–${minuteToHHmm(best[1] * 60)}` };
}

// ---------- The day's timetable ----------
const energyOf = (t: Task | undefined, kind: ScheduleItem["kind"]): Energy =>
  t?.energy ?? (kind === "learning" ? "medium" : t?.kind === "follow_up" ? "low" : t?.kind === "commitment" ? "medium" : "high");

const minuteOf = (d: Date, ctx: DayContext) => {
  const local = new TZDate(d, ctx.tz);
  return local.getHours() * 60 + local.getMinutes();
};

/** Build today's timetable from the plan, what's due today, the learning queue and the user's pins. */
export async function buildSchedule(db: DB, ctx: DayContext): Promise<StoredSchedule> {
  const [pace, energy, pinRows] = await Promise.all([
    learnedPace(db, ctx.now),
    energyProfile(db, ctx.profile, ctx.now),
    db.select().from(schedulePins).where(and(eq(schedulePins.date, ctx.day), isNull(schedulePins.removedAt))),
  ]);
  const done = new Set(ctx.completedToday.map((c) => c.title.toLowerCase()));
  const byId = new Map(ctx.ranked.map((t) => [t.id, t]));
  const items: ScheduleItem[] = [];
  const seen = new Set<string>();
  // A deadline later today; one tomorrow morning isn't "due by 08:00" today.
  const dueBy = (t: Task | undefined) => (t?.dueAt && t.dueAt > ctx.now && localDate(t.dueAt, ctx.tz) === ctx.day ? minuteOf(t.dueAt, ctx) : undefined);

  (ctx.plan?.priorities ?? []).forEach((p, i) => {
    if (done.has(p.title.toLowerCase())) return;
    const t = p.taskId ? byId.get(p.taskId) : undefined;
    if (t?.status === "done") return;
    items.push({ key: p.taskId ?? `p${i}`, title: p.title, minutes: plannedMinutes(t ?? null, pace), kind: "priority", energy: energyOf(t, "priority"), rank: i, ...(t && { taskId: t.id }), ...(dueBy(t) !== undefined && { dueMinute: dueBy(t) }) });
    if (p.taskId) seen.add(p.taskId);
  });
  ctx.dueNow.forEach((t, i) => {
    if (seen.has(t.id) || done.has(t.title.toLowerCase())) return;
    items.push({ key: t.id, title: t.title, minutes: plannedMinutes(t, pace), kind: "due", energy: energyOf(t, "due"), rank: 10 + i, taskId: t.id, ...(dueBy(t) !== undefined && { dueMinute: dueBy(t) }) });
    seen.add(t.id);
  });
  (ctx.plan?.queue ?? []).forEach((q, i) => {
    if ((q.taskId && seen.has(q.taskId)) || done.has(q.title.toLowerCase())) return;
    const t = q.taskId ? byId.get(q.taskId) : undefined;
    items.push({ key: q.taskId ?? `q${i}`, title: q.title, minutes: plannedMinutes(t ?? null, pace), kind: "task", energy: energyOf(t, "task"), rank: 20 + i, ...(t && { taskId: t.id }) });
  });
  const next = ctx.learning.tracks.length ? ctx.learningQueue[0] : undefined;
  if (next) {
    items.push({ key: `learn:${next.id}`, title: `Learn: ${next.title}`, minutes: Math.min(90, snapUp(next.estMin ?? LEARNING_MINUTES)), kind: "learning", energy: "medium", rank: 30, learningItemId: next.id });
  }

  // A focus session already running holds its time.
  const busy = blockedSpans([], toSpans(ctx.events, ctx.day, ctx.tz));
  if (ctx.mode && (ctx.mode.kind === "focus" || ctx.mode.kind === "break") && ctx.mode.until) busy.push([ctx.minuteNow, minuteOf(ctx.mode.until, ctx)]);

  const pins: PinnedItem[] = pinRows.map((p) => {
    const t = p.taskId ? (byId.get(p.taskId) ?? ctx.dueNow.find((d) => d.id === p.taskId)) : undefined;
    return {
      id: p.id,
      title: p.title,
      start: p.startMin,
      minutes: p.minutes,
      keepFree: p.keepFree,
      // A pinned lunch replaces the automatic one.
      lunch: !p.keepFree && !p.taskId && !p.learningItemId && /\blunch\b/i.test(p.title),
      ...(p.taskId && { taskId: p.taskId }),
      ...(p.learningItemId && { learningItemId: p.learningItemId }),
      ...(t?.energy && { energy: t.energy }),
    };
  });

  const wake = hhmmToMinute(ctx.profile.settings.wakeTime);
  const sleep = hhmmToMinute(ctx.profile.settings.sleepTime);
  const from = snapUp(ctx.minuteNow + 5);
  const r = buildDaySchedule({
    from,
    // Work stops an hour before bed.
    range: { start: wake, end: Math.max(wake + 60, (sleep > wake ? sleep : 24 * 60) - 60) },
    busy,
    items,
    energyAt: energy.at,
    lunch: { earliest: 12 * 60 + 30, latest: 14 * 60 + 30, minutes: 45 },
    pins,
  });
  return { ...r, pace, energy: { source: energy.source, bestHours: energy.bestHours }, builtAt: ctx.now.toISOString(), from };
}

export async function attachSchedule(db: DB, planId: string, schedule: StoredSchedule): Promise<void> {
  await db.update(dayPlans).set({ schedule }).where(eq(dayPlans.id, planId));
}

/** Save a new plan version that keeps today's priorities but gets a fresh timetable. */
export async function reschedule(db: DB, ctx: DayContext, rationale: string): Promise<{ plan: DayPlan; schedule: StoredSchedule }> {
  const plan = await savePlan(db, ctx.day, { priorities: ctx.plan?.priorities ?? [], queue: ctx.plan?.queue ?? [], rationale });
  const schedule = await buildSchedule(db, { ...ctx, plan });
  await attachSchedule(db, plan.id, schedule);
  return { plan: { ...plan, schedule }, schedule };
}

/** What's on now and next, for the chat's state snapshot. */
export function nowAndNext(schedule: StoredSchedule | null | undefined, minute: number) {
  const blocks = schedule?.blocks ?? [];
  return { now: blocks.find((b) => b.start <= minute && b.end > minute), next: blocks.find((b) => b.start > minute) };
}

/**
 * When a priority or due block has passed without being done (and the user isn't working on it),
 * reshuffle the rest of the day. At most once an hour; never during "off" or "paused".
 * Returns the slipped title, or null when nothing needed changing.
 */
export async function reshuffleIfSlipped(db: DB, ctx: DayContext): Promise<{ slipped: string; schedule: StoredSchedule } | null> {
  const s = ctx.plan?.schedule;
  if (!ctx.plan || !s || ctx.mode?.kind === "off" || ctx.mode?.kind === "paused") return null;
  if (ctx.now.getTime() - ctx.plan.createdAt.getTime() < 60 * 60_000) return null;
  const done = new Set(ctx.completedToday.map((c) => c.title.toLowerCase()));
  const slipped = s.blocks.find(
    (b) =>
      (b.kind === "priority" || b.kind === "due") &&
      !b.pinned && // the user fixed it there; a reshuffle can't move it, so it never counts as slipped
      b.end <= ctx.minuteNow - 15 &&
      !done.has(b.title.toLowerCase()) &&
      !(b.taskId && ctx.mode?.kind === "focus" && ctx.mode.taskId === b.taskId) &&
      !(b.taskId && ctx.ranked.every((t) => t.id !== b.taskId) && ctx.dueNow.every((t) => t.id !== b.taskId)), // closed some other way
  );
  if (!slipped) return null;
  const autoToday = await db
    .select({ id: dayPlans.id })
    .from(dayPlans)
    .where(and(eq(dayPlans.date, ctx.day), like(dayPlans.rationale, "auto-reshuffle:%")));
  if (autoToday.length >= MAX_AUTO_RESHUFFLES) return null; // the day has moved on; don't keep chasing it
  const r = await reschedule(db, ctx, `auto-reshuffle: "${slipped.title}" slipped`);
  return { slipped: slipped.title, schedule: r.schedule };
}

export { renderSchedule };
