/**
 * Learn the user's daily rhythm (lunch, end of the working day) from the last 4 weeks of tracked
 * activity and calendar lunches. The learning itself is pure (planning/rhythm.ts); this only reads.
 */
import { TZDate } from "@date-fns/tz";
import { and, eq, gte, ilike, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { activityBlocks, calendarEvents } from "../db/schema.ts";
import { CATEGORIES } from "../planning/categories.ts";
import { type ActivitySlot, type LunchEvent, type Rhythm, learnLunchFromActivity, learnLunchFromCalendar, learnWorkEnd, resolveRhythm } from "../planning/rhythm.ts";
import { localDate } from "../time.ts";
import type { Profile } from "./profile.ts";

const DAY = 86_400_000;
const NOT_LEISURE = Object.entries(CATEGORIES)
  .filter(([, c]) => c.kind !== "leisure")
  .map(([k]) => k);
/** Focused work: productive categories except exercise. */
const FOCUS = Object.entries(CATEGORIES)
  .filter(([k, c]) => c.kind === "productive" && k !== "health")
  .map(([k]) => k);

/** Tracked activity of the last 4 weeks, grouped by local day and start minute. */
export async function activitySlots(db: DB, tz: string, now: Date): Promise<ActivitySlot[]> {
  const since = new Date(now.getTime() - 28 * DAY);
  const local = sql`(${activityBlocks.start} at time zone ${tz}::text)`;
  const rows = await db
    .select({
      day: sql<string>`(${local})::date::text`,
      dow: sql<number>`extract(isodow from ${local})::int`,
      start: sql<number>`(extract(hour from ${local}) * 60 + extract(minute from ${local}))::int`,
      minutes: sql<number>`max(extract(epoch from (${activityBlocks.end} - ${activityBlocks.start})) / 60)::float8`,
      // Uncategorised activity still means the user was at it, so it isn't a break.
      work: sql<number>`coalesce(sum(${activityBlocks.seconds}) filter (where ${or(isNull(activityBlocks.category), inArray(activityBlocks.category, NOT_LEISURE))}), 0)::float8`,
      focus: sql<number>`coalesce(sum(${activityBlocks.seconds}) filter (where ${inArray(activityBlocks.category, FOCUS)}), 0)::float8`,
    })
    .from(activityBlocks)
    .where(and(gte(activityBlocks.start, since), lt(activityBlocks.start, now)))
    .groupBy(sql`1`, sql`2`, sql`3`);
  return rows.map((r) => ({ ...r, minutes: Math.min(120, r.minutes) }));
}

/** Calendar events named like lunch in the last 4 weeks, in local minutes. */
export async function calendarLunches(db: DB, tz: string, now: Date): Promise<LunchEvent[]> {
  const rows = await db
    .select({ start: calendarEvents.start, end: calendarEvents.end })
    .from(calendarEvents)
    .where(
      and(
        gte(calendarEvents.start, new Date(now.getTime() - 28 * DAY)),
        lt(calendarEvents.start, now),
        eq(calendarEvents.allDay, false),
        ne(calendarEvents.status, "cancelled"),
        ilike(calendarEvents.summary, "%lunch%"),
      ),
    );
  return rows.map((r) => {
    const l = new TZDate(r.start, tz);
    return { day: localDate(r.start, tz), start: l.getHours() * 60 + l.getMinutes(), minutes: Math.round((r.end.getTime() - r.start.getTime()) / 60_000) };
  });
}

/** Lunch and end of day for the timetable: settings overrides > calendar lunches > activity > defaults. */
export async function learnedRhythm(db: DB, profile: Pick<Profile, "settings" | "timezone">, now: Date): Promise<Rhythm> {
  const [slots, lunches] = await Promise.all([activitySlots(db, profile.timezone, now), calendarLunches(db, profile.timezone, now)]);
  return resolveRhythm(profile.settings, {
    activityLunch: learnLunchFromActivity(slots),
    calendarLunch: learnLunchFromCalendar(lunches),
    workEnd: learnWorkEnd(slots),
  });
}
