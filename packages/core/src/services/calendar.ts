import { and, asc, eq, gt, inArray, lt, ne } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { calendarEvents } from "../db/schema.ts";
import type { CalendarEventSpan } from "../planning/slots.ts";
import { localDate, localToDate } from "../time.ts";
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
