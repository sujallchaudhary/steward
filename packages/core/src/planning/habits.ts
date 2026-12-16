/**
 * Habits as soft recurring items (pure). Which days a habit runs on uses the recurrence vocabulary
 * (planning/recurrence.ts): "daily", "weekdays", "weekly:MO,WE,FR" (plus "weekends" as a shorthand),
 * without intervals or monthly rules (a habit is about a weekly rhythm, not a calendar).
 * No streaks and no guilt: a habit that doesn't fit today is skipped quietly.
 */
import { type Energy, WEEKDAY_CODES } from "../db/schema.ts";
import { parseRecurrence } from "./recurrence.ts";
import type { ScheduleHabit } from "./schedule.ts";
import { MINUTES_PER_DAY, hhmmToMinute } from "./slots.ts";

/** After priorities (rank 0–9) and things due today (10+), before the queue (20+) and learning (30). */
export const HABIT_RANK = 19.5;
export const HABIT_MINUTES = { min: 5, max: 240 } as const;

/**
 * Normalise a day rule: "daily" | "weekdays" | "weekends" | "weekly:MO,TH" (case-insensitive; codes in
 * week order). Every day of the week collapses to "daily", Monday–Friday to "weekdays". Throws on anything else.
 */
export function normalizeHabitDays(input: string): string {
  const raw = input.trim().toLowerCase();
  if (raw === "weekends") return "weekly:SA,SU";
  let rule;
  try {
    rule = parseRecurrence(raw);
  } catch {
    throw new Error(`Invalid habit days "${input}". Use daily, weekdays, weekends or weekly:MO,WE,FR.`);
  }
  if (rule.interval !== 1 || (rule.type !== "daily" && rule.type !== "weekly")) throw new Error(`Habit days must be daily, weekdays, weekends or weekly:MO,WE,FR (got "${input}").`);
  if (rule.type === "daily" || rule.weekdays.length === 7) return "daily";
  if (rule.weekdays.join() === "1,2,3,4,5") return "weekdays";
  // Week order Monday → Sunday reads naturally.
  const order = [...rule.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  return `weekly:${order.map((d) => WEEKDAY_CODES[d]).join(",")}`;
}

/** The weekdays (0 = Sunday) a normalised rule runs on. */
export function habitWeekdays(days: string): number[] {
  const rule = parseRecurrence(normalizeHabitDays(days));
  return rule.type === "weekly" ? rule.weekdays : [0, 1, 2, 3, 4, 5, 6];
}

/** JS weekday (0 = Sunday) of a local date "YYYY-MM-DD". */
export const weekdayOf = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();

/** What the scheduler needs from a stored habit. */
export interface HabitLike {
  id: string;
  title: string;
  days: string;
  idealTime: string | null;
  windowStart: string | null;
  windowEnd: string | null;
  minMin: number;
  maxMin: number;
  energy: Energy;
  active: boolean;
  archivedAt: Date | null;
  /** Local date the user marked it done or skipped; it isn't scheduled that day. */
  clearedOn?: string | null;
}

/**
 * Today's habits as scheduler items: active, not archived, and running on this weekday. A missing window
 * is the waking day (wake to bedtime); an ideal time outside the window is clamped into it.
 */
export function habitsForDay(habits: HabitLike[], day: string, waking: { wake: number; sleep: number }): ScheduleHabit[] {
  const weekday = weekdayOf(day);
  const bed = waking.sleep > waking.wake ? waking.sleep : MINUTES_PER_DAY;
  return habits
    .filter((h) => h.active && !h.archivedAt && h.clearedOn !== day && habitWeekdays(h.days).includes(weekday))
    .map((h) => {
      const earliest = h.windowStart ? hhmmToMinute(h.windowStart) : waking.wake;
      const end = h.windowEnd ? hhmmToMinute(h.windowEnd) : bed;
      const latest = end > earliest ? end : MINUTES_PER_DAY; // a window ending after midnight stops at midnight
      const ideal = h.idealTime ? Math.min(Math.max(hhmmToMinute(h.idealTime), earliest), latest) : undefined;
      return {
        key: `habit:${h.id}`,
        title: h.title,
        habitId: h.id,
        earliest,
        latest,
        ...(ideal !== undefined && { ideal }),
        minMinutes: Math.min(h.minMin, h.maxMin),
        maxMinutes: h.maxMin,
        energy: h.energy,
        rank: HABIT_RANK,
      };
    });
}

/** "weekdays", "Mon, Wed, Fri", "every day": for chat and the dashboard. */
export function describeHabitDays(days: string): string {
  const n = normalizeHabitDays(days);
  if (n === "daily") return "every day";
  if (n === "weekdays") return "weekdays";
  if (n === "weekly:SA,SU") return "weekends";
  const names: Record<string, string> = { MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun" };
  return n
    .slice("weekly:".length)
    .split(",")
    .map((c) => names[c])
    .join(", ");
}
