/**
 * Smarter scheduling: turn today's plan into a realistic timetable, using what Steward has learned:
 *  - pace: how long the user's tasks really take vs. their estimates (from focus sessions)
 *  - energy: when they do focused work (from tracked activity), else a default curve from wake time
 * The LLM chooses priorities; everything here is deterministic.
 */
import { TZDate } from "@date-fns/tz";
import { and, eq, gte, inArray, isNotNull, isNull, like, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type Energy, type StoredSchedule, activityBlocks, dayPlans, goals, habits, modes, schedulePins, tasks } from "../db/schema.ts";
import { CATEGORIES } from "../planning/categories.ts";
import { type Pace, type PaceBucket, type PaceSubject, paceFor, paceFromSamples } from "../planning/pace.ts";
import { workEndFrom } from "../planning/rhythm.ts";
import { habitsForDay, weekdayOf } from "../planning/habits.ts";
import { rangeWithWorkHours, workHoursOn } from "../planning/workhours.ts";
import { type PinnedItem, type PreviousSchedule, type ScheduleItem, buildDaySchedule, renderSchedule } from "../planning/schedule.ts";
import { SLOT_MINUTES, blockedSpans, hhmmToMinute, minuteToHHmm, snapUp } from "../planning/slots.ts";
import { localDate } from "../time.ts";
import { toSpans } from "./calendar.ts";
import { learnedRhythm } from "./rhythm.ts";
import { type DayPlan, savePlan } from "./plans.ts";
import type { Profile } from "./profile.ts";
import type { Task } from "./tasks.ts";
import type { DayContext } from "./today.ts";

const DAY = 86_400_000;
const DEFAULT_MINUTES: Record<Task["kind"], number> = { task: 45, commitment: 30, follow_up: 15 };
const LEARNING_MINUTES = 30;
const MAX_AUTO_RESHUFFLES = 3;

// ---------- Pace ----------
export type { Pace };

/**
 * Learned from tasks finished in the last 60 days that had an estimate and focus sessions on them.
 * Needs 3+ samples; the median keeps one marathon session from skewing it. Per-type buckets
 * (type of work, goal, energy, kind) come along when they have enough samples (planning/pace.ts).
 */
export async function learnedPace(db: DB, now: Date): Promise<Pace> {
  const since = new Date(now.getTime() - 60 * DAY);
  const rows = await db
    .select({
      taskId: tasks.id,
      est: tasks.estMin,
      title: tasks.title,
      kind: tasks.kind,
      energy: tasks.energy,
      goalId: tasks.goalId,
      goalTitle: goals.title,
      minutes: sql<number>`sum(least(240, extract(epoch from (coalesce(${modes.endedAt}, ${modes.until}, ${modes.startedAt}) - ${modes.startedAt})) / 60))::float8`,
    })
    .from(tasks)
    .innerJoin(modes, and(eq(modes.taskId, tasks.id), eq(modes.kind, "focus")))
    .leftJoin(goals, eq(goals.id, tasks.goalId))
    .where(and(eq(tasks.status, "done"), isNotNull(tasks.estMin), gte(tasks.completedAt, since)))
    .groupBy(tasks.id, tasks.estMin, goals.title);
  return paceFromSamples(
    rows.filter((r) => r.est && r.est > 0 && r.minutes >= 5).map((r) => ({ ratio: r.minutes / r.est!, title: r.title, kind: r.kind, energy: r.energy, goalId: r.goalId, goalTitle: r.goalTitle })),
  );
}

type PlannableTask = Pick<Task, "estMin" | "kind"> & Partial<Pick<Task, "title" | "energy" | "goalId">>;

/** Planned minutes and the pace bucket used: estimate (or a default by kind) × the most specific reliable pace, on the 15-minute grid. */
export function plannedFor(task: PlannableTask | null, pace: Pace, fallback = 45): { minutes: number; bucket?: PaceBucket } {
  const base = task?.estMin ?? (task ? DEFAULT_MINUTES[task.kind] : fallback);
  const p = paceFor(task as PaceSubject | null, pace);
  return { minutes: Math.min(240, Math.max(SLOT_MINUTES, snapUp(base * p.multiplier))), ...(p.bucket && { bucket: p.bucket }) };
}

/**
 * Work left on a task for deadline risk: estimate (or a default by kind) × pace, on the grid, without the
 * 4-hour cap a single day's block has (a 10-hour report is 10 hours of work, spread over days).
 */
export function workMinutes(task: PlannableTask, pace: Pace): number {
  const base = task.estMin ?? DEFAULT_MINUTES[task.kind];
  return Math.max(SLOT_MINUTES, snapUp(base * paceFor(task as PaceSubject, pace).multiplier));
}

/** Planned minutes for a task: its estimate (or a default by kind) × pace, on the 15-minute grid. */
export function plannedMinutes(task: PlannableTask | null, pace: Pace, fallback = 45): number {
  return plannedFor(task, pace, fallback).minutes;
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
export const energyOf = (t: Pick<Task, "energy" | "kind"> | undefined, kind: ScheduleItem["kind"]): Energy =>
  t?.energy ?? (kind === "learning" ? "medium" : t?.kind === "follow_up" ? "low" : t?.kind === "commitment" ? "medium" : "high");

const minuteOf = (d: Date, ctx: DayContext) => {
  const local = new TZDate(d, ctx.tz);
  return local.getHours() * 60 + local.getMinutes();
};

/**
 * Build today's timetable from the plan, what's due today, the learning queue and the user's pins.
 * `previous` (the last stored timetable) keeps the new one close to it: see `buildDaySchedule`.
 */
export async function buildSchedule(db: DB, ctx: DayContext, opts: { previous?: PreviousSchedule } = {}): Promise<StoredSchedule> {
  const [pace, energy, rhythm, pinRows, habitRows] = await Promise.all([
    learnedPace(db, ctx.now),
    energyProfile(db, ctx.profile, ctx.now),
    learnedRhythm(db, ctx.profile, ctx.now),
    db.select().from(schedulePins).where(and(eq(schedulePins.date, ctx.day), isNull(schedulePins.removedAt))),
    db.select().from(habits).where(and(eq(habits.active, true), isNull(habits.archivedAt))).orderBy(habits.createdAt, habits.id),
  ]);
  const used = new Map<string, PaceBucket & { items: number }>();
  // Free-text priorities have no task, but their title still says what kind of work they are.
  const planned = (t: Task | undefined, title: string) => {
    const r = plannedFor(t ?? { estMin: null, kind: "task", title }, pace);
    if (r.bucket) used.set(r.bucket.key, { ...r.bucket, items: (used.get(r.bucket.key)?.items ?? 0) + 1 });
    return r.minutes;
  };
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
    items.push({ key: p.taskId ?? `p${i}`, title: p.title, minutes: planned(t, p.title), kind: "priority", energy: energyOf(t, "priority"), rank: i, ...(t && { taskId: t.id }), ...(dueBy(t) !== undefined && { dueMinute: dueBy(t) }) });
    if (p.taskId) seen.add(p.taskId);
  });
  ctx.dueNow.forEach((t, i) => {
    if (seen.has(t.id) || done.has(t.title.toLowerCase())) return;
    items.push({ key: t.id, title: t.title, minutes: planned(t, t.title), kind: "due", energy: energyOf(t, "due"), rank: 10 + i, taskId: t.id, ...(dueBy(t) !== undefined && { dueMinute: dueBy(t) }) });
    seen.add(t.id);
  });
  (ctx.plan?.queue ?? []).forEach((q, i) => {
    if ((q.taskId && seen.has(q.taskId)) || done.has(q.title.toLowerCase())) return;
    const t = q.taskId ? byId.get(q.taskId) : undefined;
    items.push({ key: q.taskId ?? `q${i}`, title: q.title, minutes: planned(t, q.title), kind: "task", energy: energyOf(t, "task"), rank: 20 + i, ...(t && { taskId: t.id }) });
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
  const from = snapUp(ctx.minuteNow + 5);
  // Work stops at the user's usual end of day (set or learned), else an hour before bed.
  const workEnd = workEndFrom(rhythm, ctx.profile.settings, from);
  // A lunch already on today's calendar is busy time; don't add a second one.
  const lunchOnCalendar = ctx.events.some((e) => !e.allDay && /lunch/i.test(e.summary ?? ""));
  // Habits, per-weekday working hours and the post-meeting buffer (Settings): see planning/habits.ts, workhours.ts.
  const settings = ctx.profile.settings;
  const workHours = workHoursOn(settings, weekdayOf(ctx.day));
  const dayHabits = habitsForDay(habitRows, ctx.day, { wake, sleep: hhmmToMinute(settings.sleepTime) });
  const r = buildDaySchedule({
    from,
    range: rangeWithWorkHours({ start: wake, end: workEnd.minute }, workHours),
    busy,
    items,
    energyAt: energy.at,
    lunch: lunchOnCalendar ? null : { earliest: rhythm.lunch.earliest, latest: rhythm.lunch.latest, minutes: rhythm.lunch.minutes },
    pins,
    ...(opts.previous && { previous: opts.previous }),
    ...(dayHabits.length > 0 && { habits: dayHabits }),
    ...(workHours !== undefined && { workHours }),
    postMeetingBufferMin: settings.postMeetingBufferMin ?? 0,
  });
  const byType = [...used.values()].map(({ key, label, multiplier, samples, items }) => ({ key, label, multiplier, samples, items }));
  return {
    ...r,
    pace: { multiplier: pace.multiplier, samples: pace.samples, ...(byType.length && { byType }) },
    energy: { source: energy.source, bestHours: energy.bestHours },
    rhythm: {
      lunch: lunchOnCalendar ? null : { start: rhythm.lunch.start, minutes: rhythm.lunch.minutes, source: rhythm.lunch.source },
      workEnd: { minute: workEnd.minute, source: workEnd.source },
      ...(workHours !== undefined && { workHours }),
    },
    builtAt: ctx.now.toISOString(),
    from,
  };
}

export async function attachSchedule(db: DB, planId: string, schedule: StoredSchedule): Promise<void> {
  await db.update(dayPlans).set({ schedule }).where(eq(dayPlans.id, planId));
}

/**
 * Save a new plan version that keeps today's priorities but gets a fresh timetable. The current
 * timetable is the starting point: unchanged input gives the same plan, and work only moves when it
 * has to or gains clearly (a small move penalty). `keep` (after a slip) keeps every still-valid block
 * exactly where it was and reflows only the rest; `slipped` names the block that slipped, for "moved: X slipped".
 */
export async function reschedule(db: DB, ctx: DayContext, rationale: string, opts: { keep?: boolean; slipped?: string } = {}): Promise<{ plan: DayPlan; schedule: StoredSchedule }> {
  const stored = ctx.plan?.schedule;
  const previous: PreviousSchedule | undefined = stored?.blocks.length ? { blocks: stored.blocks, ...(opts.keep && { keep: true }), ...(opts.slipped && { slipped: opts.slipped }) } : undefined;
  const plan = await savePlan(db, ctx.day, { priorities: ctx.plan?.priorities ?? [], queue: ctx.plan?.queue ?? [], rationale });
  const schedule = await buildSchedule(db, { ...ctx, plan }, previous ? { previous } : {});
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
  // Reflow only after the slip: blocks that still work stay put.
  const r = await reschedule(db, ctx, `auto-reshuffle: "${slipped.title}" slipped`, { keep: true, slipped: slipped.title });
  return { slipped: slipped.title, schedule: r.schedule };
}

export { renderSchedule };
