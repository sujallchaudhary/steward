import { and, asc, eq, gt, inArray, lt, ne } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { calendarEvents } from "../db/schema.ts";
import { createHash } from "node:crypto";
import { type CalendarEventSpan, type DayRange, MINUTES_PER_DAY, blockedSpans, freeGaps, hhmmToMinute, snapUp } from "../planning/slots.ts";
import { localDate, localToDate } from "../time.ts";
import { AmbiguousIdError, NotFoundError } from "./ids.ts";
import { TZDate } from "@date-fns/tz";

export type CalendarEvent = typeof calendarEvents.$inferSelect;
export type CalendarEventInput = typeof calendarEvents.$inferInsert;

export async function upsertCalendarEvents(db: DB, events: CalendarEventInput[]): Promise<void> {
  for (const e of events) {
    await db
      .insert(calendarEvents)
      .values(e)
      .onConflictDoUpdate({ target: calendarEvents.id, set: { ...e, updatedAt: new Date() } });
  }
}

export async function deleteCalendarEvents(db: DB, ids: string[]): Promise<void> {
  if (ids.length) await db.delete(calendarEvents).where(inArray(calendarEvents.id, ids));
}

export async function clearCalendar(db: DB, calendarId: string): Promise<void> {
  await db.delete(calendarEvents).where(eq(calendarEvents.calendarId, calendarId));
}

/** Non-cancelled events overlapping the user's local day. */
export async function eventsForDay(db: DB, day: string, tz: string): Promise<CalendarEvent[]> {
  const start = localToDate(day, "00:00", tz);
  const end = new Date(start.getTime() + 24 * 3_600_000 + 3_600_000); // +1h slack for DST days
  const rows = await db
    .select()
    .from(calendarEvents)
    .where(and(lt(calendarEvents.start, end), gt(calendarEvents.end, start), ne(calendarEvents.status, "cancelled")))
    .orderBy(asc(calendarEvents.start));
  return rows.filter((e) => e.allDay || localDate(e.start, tz) === day || localDate(e.end, tz) === day || (e.start < start && e.end > start));
}

const minuteOfDay = (d: Date, tz: string) => {
  const l = new TZDate(d, tz);
  return l.getHours() * 60 + l.getMinutes();
};

/** Convert events to slot-grid spans for `day` (clamped to that day). */
export function toSpans(events: CalendarEvent[], day: string, tz: string): CalendarEventSpan[] {
  return events.map((e) => {
    const startsToday = localDate(e.start, tz) === day;
    const endsToday = localDate(e.end, tz) === day;
    return {
      allDay: e.allDay,
      busy: e.busy,
      startMinute: startsToday ? minuteOfDay(e.start, tz) : 0,
      endMinute: endsToday ? minuteOfDay(e.end, tz) : 24 * 60,
    };
  });
}

/**
 * Replace everything we mirror for `calendarId` that overlaps [from, to) with `events`.
 * Windowed polling (every ~10 min) is simpler and more robust than syncToken bookkeeping
 * for one person's calendar, and deletions/cancellations fall out naturally.
 */
export async function replaceCalendarWindow(
  db: DB,
  calendarId: string,
  from: Date,
  to: Date,
  events: CalendarEventInput[],
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(calendarEvents)
      .where(and(eq(calendarEvents.calendarId, calendarId), lt(calendarEvents.start, to), gt(calendarEvents.end, from)));
    for (const e of events) {
      await tx.insert(calendarEvents).values(e).onConflictDoUpdate({ target: calendarEvents.id, set: { ...e, updatedAt: new Date() } });
    }
  });
}

// ---------- Reading the calendar for the assistant (calendar_events / find_free_time) ----------

/** 8-char display id for a calendar event (Google ids share long prefixes across recurring instances). */
export function calendarShortId(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 8);
}

/** Resolve a full event id or its short id (prefix of `calendarShortId`, >= 4 chars) to the stored event. */
export async function resolveCalendarEvent(db: DB, ref: string): Promise<CalendarEvent> {
  const r = ref.trim();
  const [exact] = await db.select().from(calendarEvents).where(eq(calendarEvents.id, r));
  if (exact) return exact;
  const p = r.toLowerCase();
  if (!/^[0-9a-f]{4,8}$/.test(p)) throw new NotFoundError(`No calendar event with id "${ref}"`);
  const rows = (await db.select().from(calendarEvents)).filter((e) => calendarShortId(e.id).startsWith(p));
  if (rows.length === 0) throw new NotFoundError(`No calendar event with id "${ref}". Use calendar_events to look it up.`);
  if (rows.length > 1) throw new AmbiguousIdError(`Event id "${ref}" is ambiguous; use more characters`);
  return rows[0]!;
}

/** Split a stored id (`${calendarId}:${googleEventId}`) back into its parts. */
export function splitCalendarEventId(e: Pick<CalendarEvent, "id" | "calendarId">): { calendarId: string; eventId: string } {
  const prefix = `${e.calendarId}:`;
  return { calendarId: e.calendarId, eventId: e.id.startsWith(prefix) ? e.id.slice(prefix.length) : e.id.slice(e.id.indexOf(":") + 1) };
}

/** The calendar day after "YYYY-MM-DD". */
export function nextLocalDay(day: string, n = 1): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + n)).toISOString().slice(0, 10);
}

/** Local days from `from` to `to` inclusive ("YYYY-MM-DD"). */
export function localDaysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to && days.length < 400; day = nextLocalDay(day)) days.push(day);
  return days;
}

/** All-day events are stored at UTC midnight of their date; end is exclusive. */
const allDayDates = (e: CalendarEvent) => ({ first: e.start.toISOString().slice(0, 10), endExclusive: e.end.toISOString().slice(0, 10) });

/** Does `e` fall on local `day`? Timed events overlap [day 00:00, next day 00:00) in tz. */
export function eventOnDay(e: CalendarEvent, day: string, tz: string): boolean {
  if (e.allDay) {
    const { first, endExclusive } = allDayDates(e);
    return first <= day && (day < endExclusive || first === endExclusive);
  }
  return e.start < localToDate(nextLocalDay(day), "00:00", tz) && e.end > localToDate(day, "00:00", tz);
}

/** Non-cancelled events touching any local day in [fromDay, toDay], grouped by day (an event can span several). */
export async function eventsByDay(db: DB, fromDay: string, toDay: string, tz: string): Promise<Array<{ day: string; events: CalendarEvent[] }>> {
  const days = localDaysBetween(fromDay, toDay);
  if (!days.length) return [];
  const slack = 36 * 3_600_000; // covers every UTC offset and the UTC-midnight storage of all-day events
  const from = new Date(localToDate(fromDay, "00:00", tz).getTime() - slack);
  const to = new Date(localToDate(toDay, "23:59", tz).getTime() + slack);
  const rows = await db
    .select()
    .from(calendarEvents)
    .where(and(lt(calendarEvents.start, to), gt(calendarEvents.end, from), ne(calendarEvents.status, "cancelled")))
    .orderBy(asc(calendarEvents.start));
  return days.map((day) => ({ day, events: rows.filter((e) => eventOnDay(e, day, tz)) }));
}

export const DAY_PARTS = ["morning", "afternoon", "evening"] as const;
export type DayPart = (typeof DAY_PARTS)[number];
const PART_RANGES: Record<DayPart, DayRange> = {
  morning: { start: 0, end: 12 * 60 },
  afternoon: { start: 12 * 60, end: 17 * 60 },
  evening: { start: 17 * 60, end: 24 * 60 },
};

export interface FreeTimeQuery {
  fromDay: string;
  toDay: string;
  tz: string;
  minutes: number;
  /** Waking hours, "HH:mm". A bedtime at/before wake (e.g. 00:30) means "until midnight". */
  wake: string;
  sleep: string;
  part?: DayPart;
  /** Extra window, "HH:mm" (intersected with waking hours and `part`). */
  windowStart?: string;
  windowEnd?: string;
  /** Max options to return (default 5) and per day (default 3). */
  limit?: number;
  perDay?: number;
}

export interface FreeSlot {
  day: string;
  start: Date;
  end: Date;
  /** The free gap this slot sits in ends here (so the user knows how much room there is). */
  gapEnd: Date;
}

const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

/** Free slots of `minutes` within waking hours (and the optional part/window), earliest first; never in the past. */
export async function findFreeTime(db: DB, q: FreeTimeQuery, now: Date): Promise<FreeSlot[]> {
  const wake = hhmmToMinute(q.wake);
  const sleepRaw = hhmmToMinute(q.sleep);
  let range: DayRange = { start: wake, end: sleepRaw > wake ? sleepRaw : MINUTES_PER_DAY };
  const clip = (r: DayRange) => (range = { start: Math.max(range.start, r.start), end: Math.min(range.end, r.end) });
  if (q.part) clip(PART_RANGES[q.part]);
  if (q.windowStart || q.windowEnd) clip({ start: q.windowStart ? hhmmToMinute(q.windowStart) : 0, end: q.windowEnd ? hhmmToMinute(q.windowEnd) || MINUTES_PER_DAY : MINUTES_PER_DAY });
  if (range.end - range.start < q.minutes) return [];

  const today = localDate(now, q.tz);
  const nowMinute = minuteOfDay(now, q.tz);
  const out: FreeSlot[] = [];
  for (const { day, events } of await eventsByDay(db, q.fromDay, q.toDay, q.tz)) {
    if (day < today) continue;
    const spans = blockedSpans([], toSpans(events, day, q.tz));
    const from = day === today ? Math.max(range.start, snapUp(nowMinute + 5)) : range.start;
    const gaps = freeGaps(spans, range, from, q.minutes)
      .map((g) => ({ start: g.start, end: Math.min(g.end, range.end) }))
      .filter((g) => g.end - g.start >= q.minutes);
    for (const g of gaps.slice(0, q.perDay ?? 3)) {
      const start = localToDate(day, hhmm(g.start), q.tz);
      out.push({ day, start, end: new Date(start.getTime() + q.minutes * 60_000), gapEnd: g.end >= MINUTES_PER_DAY ? localToDate(day, "23:59", q.tz) : localToDate(day, hhmm(g.end), q.tz) });
    }
    if (out.length >= (q.limit ?? 5)) break;
  }
  return out.slice(0, q.limit ?? 5);
}

/** Busy, timed events overlapping [start, end) (for overlap warnings). */
export async function overlappingEvents(db: DB, start: Date, end: Date, excludeId?: string): Promise<CalendarEvent[]> {
  const rows = await db
    .select()
    .from(calendarEvents)
    .where(and(lt(calendarEvents.start, end), gt(calendarEvents.end, start), ne(calendarEvents.status, "cancelled")))
    .orderBy(asc(calendarEvents.start));
  return rows.filter((e) => !e.allDay && e.busy && e.id !== excludeId);
}
