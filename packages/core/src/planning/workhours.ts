/**
 * Per-weekday working hours (Settings → Timetable rhythm), pure. A weekday with hours bounds work
 * items (priorities, due, queue) to them; null is a day off from work; a weekday left out falls back
 * to wake time → the learned end of day, as before. Learning and habits are never bound by them, and
 * neither is free-time finding (`find_free_time`): free time isn't work time.
 */
import { type ProfileSettings, WEEKDAY_CODES } from "../db/schema.ts";
import { hhmmToMinute } from "./slots.ts";

/** Working hours on a weekday (0 = Sunday): minutes of the day, null = no work, undefined = not set. */
export function workHoursOn(settings: Pick<ProfileSettings, "workHours">, weekday: number): { start: number; end: number } | null | undefined {
  const all = settings.workHours;
  if (!all) return undefined;
  const code = WEEKDAY_CODES[weekday]!;
  if (!(code in all)) return undefined;
  const h = all[code];
  if (!h) return null;
  const start = hhmmToMinute(h.start);
  const end = hhmmToMinute(h.end);
  return end > start ? { start, end } : null;
}

/**
 * The day's range for the scheduler: wake → end of day, widened to cover today's working hours
 * (a late Monday), so work hours always fit inside it.
 */
export function rangeWithWorkHours(range: { start: number; end: number }, hours: { start: number; end: number } | null | undefined) {
  return hours ? { start: Math.min(range.start, hours.start), end: Math.max(range.end, hours.end) } : range;
}
