/**
 * Calendar tools: read the mirrored Google Calendar, find free time, sync, and *propose* changes.
 * Nothing here writes to Google: proposals become approval requests, and the executors in
 * apps/server/src/approvals.ts do the write once the user approves.
 */
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { ToolError } from "@anthropic-ai/sdk/lib/tools/ToolError";
import {
  type CalendarEvent,
  DAY_PARTS,
  type DB,
  calendarShortId,
  eventsByDay,
  findFreeTime,
  formatLocal,
  formatLocalShort,
  localToDate,
  getProfile,
  localDate,
  nextLocalDay,
  overlappingEvents,
  proposeApproval,
  resolveCalendarEvent,
  shortId,
  splitCalendarEventId,
  untrusted,
} from "@steward/core";
import { z } from "zod";

/** Server-side Google access the calendar tools need (absent in tests / MCP unless provided). */
export interface CalendarAccess {
  /** Pull Google Calendar into Steward now, or say why it can't. */
  sync: () => Promise<{ ok: true; events: number } | { ok: false; reason: string }>;
  /** Whether the user granted the calendar write scope (time-blocking). */
  canWrite: () => Promise<boolean>;
  /** Read one event from Google: did Steward create it? null when it doesn't exist (any more). */
  stewardEvent: (calendarId: string, eventId: string) => Promise<{ stewardCreated: boolean } | null>;
}

export interface CalendarToolDeps {
  db: DB;
  now: () => Date;
  requestApproval?: (approvalId: string, summary: string) => Promise<void>;
  calendar?: CalendarAccess;
}

export const CALENDAR_READ_TOOLS = ["calendar_events", "find_free_time"] as const;
export const CALENDAR_PROPOSAL_TOOLS = ["propose_calendar_event", "propose_calendar_change"] as const;

export const WRITE_SCOPE_HINT =
  "Steward can't add events to Google Calendar yet. To allow it: Connectors → Google Calendar → Enable time-blocking (every change still needs your OK).";
const MAX_RANGE_DAYS = 14;
const MIN_EVENT_MIN = 5;
const MAX_EVENT_MIN = 12 * 60;

function defineTool<S extends z.ZodObject>(def: Parameters<typeof betaZodTool<S>>[0]) {
  return Object.assign(betaZodTool(def), { zodSchema: def.inputSchema });
}

async function guard(fn: () => Promise<string>): Promise<string> {
  try {
    return await fn();
  } catch (err) {
    throw new ToolError(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const localDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Local date YYYY-MM-DD");
const hhmm = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/).describe("Local time HH:mm");
const localDateTime = z
  .string()
  .describe("User-local datetime YYYY-MM-DDTHH:mm (or ISO with offset). A time is required.");

/** "Thu 17 Dec" for a local day. */
const dayLabel = (day: string) => formatLocalShort(localToDate(day, "12:00", "UTC"), "UTC").slice(0, -6);
/** "16:00" in tz. */
const timeIn = (d: Date, tz: string) => formatLocal(d, tz).slice(-5);

/** "Thu 17 Dec 2026, 16:00–17:00" (end shown in full when it's on another day). */
function rangeLabel(start: Date, end: Date, tz: string): string {
  return localDate(start, tz) === localDate(end, tz) ? `${formatLocal(start, tz)}–${timeIn(end, tz)}` : `${formatLocal(start, tz)} – ${formatLocal(end, tz)}`;
}

/** Parse a datetime that must carry a time of day (date-only would silently mean 23:59). */
function parseDateTime(input: string, tz: string): Date {
  const s = input.trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) throw new Error(`Invalid datetime "${input}"`);
    return d;
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!m) throw new Error(`"${input}" needs a date and a time: YYYY-MM-DDTHH:mm`);
  return localToDate(`${m[1]}-${m[2]}-${m[3]}`, `${m[4]}:${m[5]}`, tz);
}

function eventLine(e: CalendarEvent, day: string, tz: string): string {
  let when: string;
  if (e.allDay) when = "all day";
  else {
    const startsToday = localDate(e.start, tz) === day;
    const endsToday = localDate(e.end, tz) === day;
    when = `${startsToday ? timeIn(e.start, tz) : "…"}–${endsToday ? timeIn(e.end, tz) : "…"}`;
  }
  const bits = [`• ${when} [${calendarShortId(e.id)}] ${e.summary?.trim() || "(no title)"}`];
  if (e.location) bits.push(`@ ${e.location}`);
  if (!e.busy) bits.push("(shown as free)");
  if (e.status === "tentative") bits.push("(tentative)");
  return bits.join(" ");
}

/** Validate a proposed start/end and collect overlap warnings (titles are untrusted). */
async function checkTimes(db: DB, start: Date, end: Date, now: Date, excludeId?: string): Promise<{ overlaps: CalendarEvent[] }> {
  if (end <= start) throw new Error("The end must be after the start.");
  const minutes = (end.getTime() - start.getTime()) / 60_000;
  if (minutes < MIN_EVENT_MIN) throw new Error(`That's too short (minimum ${MIN_EVENT_MIN} minutes).`);
  if (minutes > MAX_EVENT_MIN) throw new Error("That's longer than 12 hours; split it up or check the times.");
  if (start.getTime() < now.getTime() - 60_000) throw new Error("That time is in the past. Check the date against the current local date.");
  if (start.getTime() > now.getTime() + 366 * 86_400_000) throw new Error("That's more than a year away; check the year.");
  return { overlaps: await overlappingEvents(db, start, end, excludeId) };
}

function overlapNote(overlaps: CalendarEvent[], tz: string): { forUser: string; forModel: string } {
  if (!overlaps.length) return { forUser: "", forModel: "" };
  const lines = overlaps.map((e) => `${rangeLabel(e.start, e.end, tz)} ${e.summary?.trim() || "(no title)"}`);
  return {
    forUser: `\n⚠ Overlaps: ${lines.join("; ")}`,
    forModel: `\nHeads-up, it overlaps ${overlaps.length} existing event${overlaps.length > 1 ? "s" : ""} (mention this to the user):\n${untrusted("Google Calendar", lines.map((l) => `• ${l}`).join("\n"))}`,
  };
}

export function calendarTools({ db, now, requestApproval, calendar }: CalendarToolDeps) {
  const profile = () => getProfile(db);

  /** Approval preconditions shared by both proposal tools. */
  const assertCanPropose = async () => {
    if (!requestApproval || !calendar) throw new Error("Calendar changes aren't available here.");
    if (!(await calendar.canWrite())) throw new Error(WRITE_SCOPE_HINT);
  };

  return [
    defineTool({
      name: "calendar_events",
      description:
        "The user's calendar events (synced from Google) for a day or a range of up to 14 days, in their timezone, with event ids. Defaults to today.",
      inputSchema: z.object({
        from: localDay.optional().describe("First local day (default today)"),
        to: localDay.optional().describe("Last local day, inclusive (default = from)"),
      }),
      run: (i) =>
        guard(async () => {
          const { timezone: tz } = await profile();
          const from = i.from ?? localDate(now(), tz);
          const to = i.to ?? from;
          if (to < from) throw new Error("`to` is before `from`.");
          if (nextLocalDay(from, MAX_RANGE_DAYS) <= to) throw new Error(`Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
          const days = await eventsByDay(db, from, to, tz);
          const body = days.map(({ day, events }) => `${dayLabel(day)}\n${events.length ? events.map((e) => eventLine(e, day, tz)).join("\n") : "• nothing scheduled"}`).join("\n\n");
          const horizon = nextLocalDay(localDate(now(), tz), MAX_RANGE_DAYS);
          const note = to > horizon ? `\nNote: Steward mirrors the calendar only up to ${MAX_RANGE_DAYS} days ahead; later days may be missing events.` : "";
          return `Calendar ${from === to ? dayLabel(from) : `${dayLabel(from)} – ${dayLabel(to)}`} (times in ${tz}):\n${untrusted("Google Calendar", body)}${note}`;
        }),
    }),

    defineTool({
      name: "find_free_time",
      description:
        "Find free slots of a given length within the user's waking hours, around their calendar events, on a day or range (up to 14 days; default today). Optionally only morning/afternoon/evening or a time window. Use it before proposing a calendar event when the user hasn't fixed a time.",
      inputSchema: z.object({
        minutes: z.number().int().min(15).max(MAX_EVENT_MIN).describe("Length needed"),
        from: localDay.optional().describe("First local day (default today)"),
        to: localDay.optional().describe("Last local day, inclusive (default = from)"),
        part: z.enum(DAY_PARTS).optional().describe("morning (until 12:00), afternoon (12:00-17:00), evening (from 17:00)"),
        window_start: hhmm.optional(),
        window_end: hhmm.optional(),
        limit: z.number().int().min(1).max(10).optional().describe("Max options (default 5)"),
      }),
      run: (i) =>
        guard(async () => {
          const p = await profile();
          const tz = p.timezone;
          const at = now();
          const today = localDate(at, tz);
          const from = i.from ?? today;
          const to = i.to ?? from;
          if (to < from) throw new Error("`to` is before `from`.");
          if (to < today) throw new Error("That's in the past.");
          if (nextLocalDay(from, MAX_RANGE_DAYS) <= to) throw new Error(`Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
          const slots = await findFreeTime(
            db,
            {
              fromDay: from < today ? today : from,
              toDay: to,
              tz,
              minutes: i.minutes,
              wake: p.settings.wakeTime,
              sleep: p.settings.sleepTime,
              part: i.part,
              windowStart: i.window_start,
              windowEnd: i.window_end,
              limit: i.limit,
            },
            at,
          );
          const scope = `${i.minutes} min${i.part ? `, ${i.part}` : ""}${i.window_start || i.window_end ? `, ${i.window_start ?? "wake"}–${i.window_end ?? "bedtime"}` : ""}, waking hours ${p.settings.wakeTime}–${p.settings.sleepTime} ${tz}`;
          if (!slots.length) return `No free slot (${scope}) between ${dayLabel(from)} and ${dayLabel(to)}.`;
          return [
            `Free options (${scope}):`,
            ...slots.map((s) => {
              const room = (s.gapEnd.getTime() - s.end.getTime()) / 60_000;
              return `• ${dayLabel(s.day)} ${timeIn(s.start, tz)}–${timeIn(s.end, tz)}${room >= 15 ? ` (free until ${timeIn(s.gapEnd, tz)})` : ""}`;
            }),
          ].join("\n");
        }),
    }),

    defineTool({
      name: "sync_calendar",
      description: "Pull the latest from Google Calendar right now (it also syncs every few minutes on its own). Use when the user says their calendar changed or events look stale.",
      inputSchema: z.object({}),
      run: () =>
        guard(async () => {
          if (!calendar) throw new Error("Calendar sync isn't available here.");
          const r = await calendar.sync();
          return r.ok ? `Synced Google Calendar: ${r.events} event${r.events === 1 ? "" : "s"} in the next 2 weeks.` : `Couldn't sync: ${r.reason}`;
        }),
    }),

    defineTool({
      name: "propose_calendar_event",
      description:
        "Propose adding one event to the user's Google Calendar (an appointment, or blocking time, e.g. \"block Saturday morning for the move\"). Nothing is added until the user approves the request. Give start and end (or minutes) in user-local time.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(120),
        start: localDateTime,
        end: localDateTime.optional(),
        minutes: z.number().int().min(MIN_EVENT_MIN).max(MAX_EVENT_MIN).optional().describe("Length, when no end is given"),
        location: z.string().max(200).optional(),
        description: z.string().max(1000).optional(),
      }),
      run: (i) =>
        guard(async () => {
          await assertCanPropose();
          const { timezone: tz } = await profile();
          const start = parseDateTime(i.start, tz);
          if (!i.end && !i.minutes) throw new Error("Give an end time or a length in minutes (ask the user if they didn't say).");
          const end = i.end ? parseDateTime(i.end, tz) : new Date(start.getTime() + i.minutes! * 60_000);
          const { overlaps } = await checkTimes(db, start, end, now());
          const note = overlapNote(overlaps, tz);
          const summary = `Add to your Google Calendar:\n“${i.title}”, ${rangeLabel(start, end, tz)} (${tz})${i.location ? `\n@ ${i.location}` : ""}${note.forUser}`;
          const event = { title: i.title, start: start.toISOString(), end: end.toISOString(), ...(i.location && { location: i.location }), ...(i.description && { description: i.description }) };
          const a = await proposeApproval(db, { kind: "calendar_event", summary, payload: { event } }, now());
          await requestApproval!(a.id, summary);
          return `Approval requested (${shortId(a.id)}) for “${i.title}”, ${rangeLabel(start, end, tz)}. It is NOT on the calendar until the user taps Approve.${note.forModel}`;
        }),
    }),

    defineTool({
      name: "propose_calendar_change",
      description:
        "Propose moving or deleting an event that Steward itself added to the user's Google Calendar (focus blocks, events added via propose_calendar_event). Events Steward didn't create can't be changed. Needs the user's approval. Get the event id from calendar_events.",
      inputSchema: z.object({
        event_id: z.string().min(4).describe("Event id from calendar_events"),
        action: z.enum(["move", "delete"]),
        start: localDateTime.optional().describe("New start (move)"),
        end: localDateTime.optional().describe("New end (move; default keeps the length)"),
      }),
      run: (i) =>
        guard(async () => {
          await assertCanPropose();
          const { timezone: tz } = await profile();
          const ev = await resolveCalendarEvent(db, i.event_id);
          const { calendarId, eventId } = splitCalendarEventId(ev);
          const info = await calendar!.stewardEvent(calendarId, eventId);
          if (!info) throw new Error("That event no longer exists on Google Calendar. Try sync_calendar.");
          if (!info.stewardCreated) throw new Error("Steward only moves or deletes events it created itself; the user can change this one in Google Calendar.");
          const title = ev.summary?.trim() || "(no title)";
          const was = rangeLabel(ev.start, ev.end, tz);
          let summary: string;
          let change: Record<string, string>;
          let forModel = "";
          if (i.action === "delete") {
            if (ev.end.getTime() < now().getTime()) throw new Error("That event is already over.");
            summary = `Remove from your Google Calendar:\n“${title}”, ${was} (${tz})`;
            change = { calendarId, eventId, action: "delete" };
          } else {
            if (!i.start) throw new Error("A move needs the new start time.");
            const start = parseDateTime(i.start, tz);
            const end = i.end ? parseDateTime(i.end, tz) : new Date(start.getTime() + (ev.end.getTime() - ev.start.getTime()));
            const { overlaps } = await checkTimes(db, start, end, now(), ev.id);
            const note = overlapNote(overlaps, tz);
            forModel = note.forModel;
            summary = `Move on your Google Calendar:\n“${title}”\nfrom ${was}\nto ${rangeLabel(start, end, tz)} (${tz})${note.forUser}`;
            change = { calendarId, eventId, action: "move", start: start.toISOString(), end: end.toISOString() };
          }
          const a = await proposeApproval(db, { kind: "calendar_change", summary, payload: { change } }, now());
          await requestApproval!(a.id, summary);
          return `Approval requested (${shortId(a.id)}). Nothing changes on the calendar until the user taps Approve.${forModel}`;
        }),
    }),
  ];
}
