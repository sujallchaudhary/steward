/**
 * Habits: soft recurring items ("run 30–45 min around 07:00 on weekdays"). On a matching day each
 * active habit becomes a soft item in the timetable (`habitsForDay` → `buildSchedule`): near its ideal
 * time inside its window, shrinking toward its minimum, skipped quietly when it doesn't fit. No streaks,
 * no guilt. Never deleted: archiving sets archived_at.
 */
import { asc, eq, isNull } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type Energy, type StoredSchedule, habits } from "../db/schema.ts";
import { HABIT_MINUTES, describeHabitDays, normalizeHabitDays } from "../planning/habits.ts";
import { hhmmToMinute } from "../planning/slots.ts";
import { resolveId, shortId } from "./ids.ts";
import { reschedule } from "./schedule.ts";
import { buildDayContext } from "./today.ts";

export type Habit = typeof habits.$inferSelect;

export interface HabitInput {
  title: string;
  /** "daily" | "weekdays" | "weekends" | "weekly:MO,WE,FR" (default daily). */
  days?: string;
  /** "HH:mm" local. */
  idealTime?: string | null;
  /** "HH:mm" local; null = from wake time / until bedtime. */
  windowStart?: string | null;
  windowEnd?: string | null;
  minMin?: number;
  maxMin?: number;
  energy?: Energy;
  active?: boolean;
}

export class HabitError extends Error {}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The day rule, normalised; a bad one is the user's to fix (HabitError). */
function daysRule(input: string): string {
  try {
    return normalizeHabitDays(input);
  } catch (err) {
    throw new HabitError(err instanceof Error ? err.message : String(err));
  }
}

function checkTime(label: string, v: string | null | undefined) {
  if (v != null && !HHMM.test(v)) throw new HabitError(`${label} must be a 24-hour time like 07:00 (got "${v}").`);
}

/** Validate a full habit (after applying a patch). Throws HabitError with a sentence the user can act on. */
function validate(h: Required<Pick<HabitInput, "title" | "days" | "minMin" | "maxMin">> & Pick<HabitInput, "idealTime" | "windowStart" | "windowEnd">): void {
  if (!h.title.trim()) throw new HabitError("A habit needs a title.");
  checkTime("Ideal time", h.idealTime);
  checkTime("Window start", h.windowStart);
  checkTime("Window end", h.windowEnd);
  for (const [label, m] of [["Minimum", h.minMin], ["Maximum", h.maxMin]] as const)
    if (!Number.isInteger(m) || m < HABIT_MINUTES.min || m > HABIT_MINUTES.max) throw new HabitError(`${label} minutes must be a whole number from ${HABIT_MINUTES.min} to ${HABIT_MINUTES.max}.`);
  if (h.minMin > h.maxMin) throw new HabitError(`Minimum (${h.minMin} min) can't be more than maximum (${h.maxMin} min).`);
  const start = h.windowStart ? hhmmToMinute(h.windowStart) : null;
  const end = h.windowEnd ? hhmmToMinute(h.windowEnd) : null;
  if (start !== null && end !== null) {
    if (end <= start) throw new HabitError(`The window must end after it starts (${h.windowStart}–${h.windowEnd}).`);
    if (end - start < h.minMin) throw new HabitError(`The window ${h.windowStart}–${h.windowEnd} is shorter than the minimum ${h.minMin} min.`);
  }
  if (h.idealTime) {
    const ideal = hhmmToMinute(h.idealTime);
    if ((start !== null && ideal < start) || (end !== null && ideal >= end)) throw new HabitError(`The ideal time ${h.idealTime} is outside the window.`);
  }
}

/** Active and paused habits (archived ones only with `includeArchived`), oldest first. */
export async function listHabits(db: DB, opts: { includeArchived?: boolean } = {}): Promise<Habit[]> {
  return db
    .select()
    .from(habits)
    .where(opts.includeArchived ? undefined : isNull(habits.archivedAt))
    .orderBy(asc(habits.createdAt), asc(habits.id));
}

export async function addHabit(db: DB, input: HabitInput, now: Date): Promise<Habit> {
  const maxMin = input.maxMin ?? input.minMin ?? 30;
  const h = {
    title: input.title.trim().slice(0, 200),
    days: daysRule(input.days ?? "daily"),
    idealTime: input.idealTime ?? null,
    windowStart: input.windowStart ?? null,
    windowEnd: input.windowEnd ?? null,
    minMin: input.minMin ?? maxMin,
    maxMin,
    energy: input.energy ?? "medium",
    active: input.active ?? true,
  };
  validate(h);
  const [row] = await db
    .insert(habits)
    .values({ ...h, createdAt: now, updatedAt: now })
    .returning();
  return row!;
}

async function findHabit(db: DB, idOrPrefix: string): Promise<Habit> {
  const id = await resolveId(db, habits, habits.id, idOrPrefix);
  const [row] = await db.select().from(habits).where(eq(habits.id, id));
  return row!;
}

export async function updateHabit(db: DB, idOrPrefix: string, patch: Partial<HabitInput>, now: Date): Promise<Habit> {
  const current = await findHabit(db, idOrPrefix);
  if (current.archivedAt) throw new HabitError(`"${current.title}" is archived.`);
  const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<HabitInput>;
  const next = {
    ...current,
    ...defined,
    ...(defined.title !== undefined && { title: defined.title.trim().slice(0, 200) }),
    ...(defined.days !== undefined && { days: daysRule(defined.days) }),
  };
  // Raising the minimum above the maximum (or lowering the maximum below it) moves the other along.
  if (defined.minMin !== undefined && defined.maxMin === undefined && next.minMin > next.maxMin) next.maxMin = next.minMin;
  if (defined.maxMin !== undefined && defined.minMin === undefined && next.maxMin < next.minMin) next.minMin = next.maxMin;
  validate(next);
  const [row] = await db
    .update(habits)
    .set({
      title: next.title,
      days: next.days,
      idealTime: next.idealTime,
      windowStart: next.windowStart,
      windowEnd: next.windowEnd,
      minMin: next.minMin,
      maxMin: next.maxMin,
      energy: next.energy,
      active: next.active,
      updatedAt: now,
    })
    .where(eq(habits.id, current.id))
    .returning();
  return row!;
}

/** Archive (never delete): it stops being scheduled and leaves the list. */
export async function archiveHabit(db: DB, idOrPrefix: string, now: Date): Promise<Habit> {
  const current = await findHabit(db, idOrPrefix);
  if (current.archivedAt) return current;
  const [row] = await db.update(habits).set({ archivedAt: now, active: false, updatedAt: now }).where(eq(habits.id, current.id)).returning();
  return row!;
}

/**
 * "Already did it" / "skip it today" for one local day (`as` null = undo). It only takes the habit off
 * that day's timetable: nothing is counted or kept as a streak.
 */
export async function clearHabitForDay(db: DB, idOrPrefix: string, day: string, as: "done" | "skipped" | null, now: Date): Promise<Habit> {
  const current = await findHabit(db, idOrPrefix);
  if (current.archivedAt) throw new HabitError(`"${current.title}" is archived.`);
  if (as === null && current.clearedOn !== day) throw new HabitError(`"${current.title}" wasn't marked done or skipped today.`);
  const [row] = await db
    .update(habits)
    .set(as === null ? { clearedOn: null, clearedAs: null, updatedAt: now } : { clearedOn: day, clearedAs: as, updatedAt: now })
    .where(eq(habits.id, current.id))
    .returning();
  return row!;
}

/**
 * After a habit changes: if today already has a timetable, rebuild it (a new plan version, kept close to
 * the current one) so the change shows today. Returns the new timetable, or null when there's no plan yet.
 */
export async function refreshTodayAfterHabitChange(db: DB, now: Date, reason: string): Promise<StoredSchedule | null> {
  const ctx = await buildDayContext(db, now);
  if (!ctx.plan?.schedule) return null;
  return (await reschedule(db, ctx, reason)).schedule;
}

/** "a1b2c3d4 · Run · weekdays · ideal 07:00 · window 06:30–09:00 · 30–45 min · high energy" (+ paused/archived). */
export function formatHabit(h: Habit): string {
  const window = h.windowStart || h.windowEnd ? `window ${h.windowStart ?? "wake"}–${h.windowEnd ?? "bedtime"}` : "any time while awake";
  const minutes = h.minMin === h.maxMin ? `${h.maxMin} min` : `${h.minMin}–${h.maxMin} min`;
  return [
    `${shortId(h.id)} · ${h.title}`,
    describeHabitDays(h.days),
    ...(h.idealTime ? [`ideal ${h.idealTime}`] : []),
    window,
    minutes,
    `${h.energy} energy`,
    ...(h.archivedAt ? ["archived"] : !h.active ? ["paused"] : []),
  ].join(" · ");
}
