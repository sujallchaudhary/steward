/**
 * Free-time slot finding on a 15-minute grid.
 *
 * Ported to TypeScript from Tududi `backend/modules/daily-plan/slots.js`
 * (https://github.com/chrisvel/tududi, MIT License, © Chris Veleris). See THIRD_PARTY_NOTICES.md.
 *
 * All values are minutes after local midnight in the user's timezone; spans are [start, end).
 */

export const SLOT_MINUTES = 15;
export const MINUTES_PER_DAY = 24 * 60;
export const DEFAULT_DAY_HOURS: DayRange = { start: 8 * 60, end: 18 * 60 };

export type Span = [start: number, end: number];
export interface DayRange {
  start: number;
  end: number;
}
export interface TimedItem {
  startMinute: number | null;
  durationMinutes: number;
}
export interface CalendarEventSpan {
  startMinute: number | null;
  endMinute: number | null;
  allDay: boolean;
  busy: boolean;
}

export const snapUp = (minute: number) => Math.ceil(minute / SLOT_MINUTES) * SLOT_MINUTES;
export const snap = (minute: number) => Math.round(minute / SLOT_MINUTES) * SLOT_MINUTES;

/** [start, end) spans taken by timed plan items and busy (non all-day) calendar events, sorted. */
export function blockedSpans(items: TimedItem[], events: CalendarEventSpan[]): Span[] {
  return [
    ...items
      .filter((i): i is TimedItem & { startMinute: number } => i.startMinute !== null)
      .map((i): Span => [i.startMinute, i.startMinute + i.durationMinutes]),
    ...events
      .filter((e): e is CalendarEventSpan & { startMinute: number } => !e.allDay && e.busy && e.startMinute !== null)
      .map((e): Span => [e.startMinute, e.endMinute ?? e.startMinute]),
  ].sort((a, b) => a[0] - b[0]);
}

/** The visible day: configured hours widened to fit anything scheduled outside them, snapped to hours. */
export function dayRange(items: TimedItem[], events: CalendarEventSpan[], hours: DayRange = DEFAULT_DAY_HOURS): DayRange {
  let { start, end } = hours;
  for (const item of items) {
    if (item.startMinute === null) continue;
    start = Math.min(start, item.startMinute);
    end = Math.max(end, item.startMinute + item.durationMinutes);
  }
  for (const e of events) {
    if (e.allDay || e.startMinute === null) continue;
    start = Math.min(start, e.startMinute);
    end = Math.max(end, e.endMinute ?? e.startMinute);
  }
  return { start: Math.floor(start / 60) * 60, end: Math.min(MINUTES_PER_DAY, Math.ceil(end / 60) * 60) };
}

export function overlaps(spans: Span[], start: number, duration: number): boolean {
  return spans.some(([s, e]) => start < e && s < start + duration);
}

/** Earliest grid-aligned start >= `from` where `duration` fits without a clash, or null. */
export function findFreeSlot(spans: Span[], duration: number, range: DayRange, from: number): number | null {
  let candidate = Math.max(range.start, snapUp(from));
  while (candidate + duration <= range.end) {
    const clash = spans.find(([s, e]) => candidate < e && s < candidate + duration);
    if (!clash) return candidate;
    candidate = snapUp(clash[1]);
  }
  return null;
}

/** Free gaps of at least `minLength` minutes between `from` and the end of the range. */
export function freeGaps(spans: Span[], range: DayRange, from: number, minLength = 15): DayRange[] {
  const gaps: DayRange[] = [];
  let cursor = Math.max(range.start, snapUp(from));
  for (const [s, e] of spans) {
    if (s - cursor >= minLength) gaps.push({ start: cursor, end: s });
    cursor = Math.max(cursor, e);
  }
  if (range.end - cursor >= minLength) gaps.push({ start: cursor, end: range.end });
  return gaps;
}

/** "13:45" from minutes after midnight. */
export function minuteToHHmm(minute: number): string {
  const h = Math.floor(minute / 60);
  const m = minute % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** Minutes after midnight from "HH:mm". */
export function hhmmToMinute(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}
