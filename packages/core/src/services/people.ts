/**
 * People: a light personal CRM (who the user knows, when they last talked, keep-in-touch cadences,
 * birthdays) plus the deterministic parts of meeting prep. Everything here is code: matching,
 * "last contact" updates, the keep_in_touch / meeting_prep detector candidates and the facts a
 * meeting brief is built from. The model only writes words on top (brain/src/people.ts).
 *
 * Last contact moves forward only, from: completing a promise/follow-up with them (tasks.ts), a past
 * calendar event they attended (touchFromCalendar), the user saying they talked (log_contact, the
 * dashboard, the nudge's Done button). People are never deleted: archive sets archived_at.
 */
import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, ne } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type CalendarAttendee, type MatterImpact, calendarEvents, insights, matters, people, tasks } from "../db/schema.ts";
import { formatLocalShort, localDate, localToDate } from "../time.ts";
import { containsSecret, untrusted } from "./guardrails.ts";
import { AmbiguousIdError, NotFoundError, resolveId, shortId } from "./ids.ts";
import type { MatterCandidate } from "./matters.ts";
import { respondToMatter } from "./matters.ts";
import { searchConversation, searchNotes } from "./notes.ts";
import type { DayContext } from "./today.ts";

export type Person = typeof people.$inferSelect;
type CalendarEventRow = typeof calendarEvents.$inferSelect;

const DAY = 86_400_000;
/** Default minutes before a meeting to send its brief (profile `meetingPrepMinutes`, 0 = off). */
export const DEFAULT_MEETING_PREP_MINUTES = 30;
export const CONTACT_SOURCES = ["chat", "promise", "calendar", "dashboard", "nudge"] as const;
export type ContactSource = (typeof CONTACT_SOURCES)[number];

export class PeopleError extends Error {}

// ---------- Parsing (pure) ----------

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * "weekly", "every 2 weeks", "fortnightly", "monthly", "every 10 days", "3 months", 14 → days.
 * null / "none" / "off" clears the cadence. Throws on anything else.
 */
export function parseCadence(input: string | number | null | undefined): number | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "number") {
    if (!Number.isInteger(input) || input < 1 || input > 730) throw new PeopleError("A cadence is 1 to 730 days.");
    return input;
  }
  const s = norm(input).replace(/^every\s+/, "").replace(/^once\s+(a|an|per)\s+/, "");
  if (!s || ["none", "off", "no", "never", "clear"].includes(s)) return null;
  const named: Record<string, number> = {
    daily: 1, day: 1, weekly: 7, week: 7, biweekly: 14, fortnightly: 14, fortnight: 14, "other week": 14,
    monthly: 30, month: 30, quarterly: 91, quarter: 91, yearly: 365, year: 365, annually: 365,
  };
  if (named[s]) return named[s]!;
  const m = s.match(/^(\d{1,3}|a|an|one|two|three|four|six)\s*(d|days?|w|wks?|weeks?|m|mos?|months?)$/);
  if (!m) {
    if (/^\d{1,3}$/.test(s)) return parseCadence(Number(s));
    throw new PeopleError(`I can't read "${input}" as a cadence. Try "weekly", "every 2 weeks", "monthly" or a number of days.`);
  }
  const words: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, six: 6 };
  const n = words[m[1]!] ?? Number(m[1]);
  const unit = m[2]!.startsWith("d") ? 1 : m[2]!.startsWith("w") ? 7 : 30;
  return parseCadence(n * unit);
}

export function formatCadence(days: number | null): string {
  if (!days) return "no cadence";
  if (days === 1) return "daily";
  if (days === 7) return "weekly";
  if (days === 14) return "every 2 weeks";
  if (days === 30) return "monthly";
  if (days === 91) return "quarterly";
  if (days === 365) return "yearly";
  if (days % 7 === 0) return `every ${days / 7} weeks`;
  return `every ${days} days`;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthIndex = (word: string) => MONTHS.indexOf(word.slice(0, 3).toLowerCase());
const DAYS_IN = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export interface Birthday {
  month: number;
  day: number;
  year: number | null;
}

function validBirthday(month: number, day: number, year: number | null): Birthday {
  if (month < 1 || month > 12 || day < 1 || day > DAYS_IN[month - 1]!) throw new PeopleError("That isn't a real date.");
  if (year !== null && (year < 1900 || year > 2100)) throw new PeopleError("A birth year should be between 1900 and 2100.");
  return { month, day, year };
}

/** "March 4", "4 Mar", "4th of March 1990", "1990-03-04", "03-04" (MM-DD). */
export function parseBirthday(input: string): Birthday {
  const s = input.trim().toLowerCase().replace(/,/g, " ").replace(/\s+/g, " ");
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return validBirthday(Number(m[2]), Number(m[3]), Number(m[1]));
  m = s.match(/^(?:--)?(\d{1,2})-(\d{1,2})$/);
  if (m) return validBirthday(Number(m[1]), Number(m[2]), null);
  m = s.match(/^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/);
  if (m && monthIndex(m[1]!) >= 0) return validBirthday(monthIndex(m[1]!) + 1, Number(m[2]), m[3] ? Number(m[3]) : null);
  m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?(?: of)? ([a-z]{3,9})\.?(?: (\d{4}))?$/);
  if (m && monthIndex(m[2]!) >= 0) return validBirthday(monthIndex(m[2]!) + 1, Number(m[1]), m[3] ? Number(m[3]) : null);
  throw new PeopleError(`I can't read "${input}" as a birthday. Try "March 4", "4 March 1990" or "1990-03-04".`);
}

export function formatBirthday(p: Pick<Person, "birthdayMonth" | "birthdayDay" | "birthdayYear">): string | null {
  if (!p.birthdayMonth || !p.birthdayDay) return null;
  return `${p.birthdayDay} ${MONTH_NAMES[p.birthdayMonth - 1]}${p.birthdayYear ? ` ${p.birthdayYear}` : ""}`;
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** The birthday's date ("YYYY-MM-DD") in a given year; 29 Feb falls on 28 Feb in other years. */
export function birthdayIn(year: number, month: number, day: number): string {
  const d = month === 2 && day === 29 && !isLeap(year) ? 28 : day;
  return `${year}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Next birthday on or after local `today` ("YYYY-MM-DD"), and how many days away it is. */
export function nextBirthday(p: Pick<Person, "birthdayMonth" | "birthdayDay">, today: string): { date: string; inDays: number } | null {
  if (!p.birthdayMonth || !p.birthdayDay) return null;
  const year = Number(today.slice(0, 4));
  let date = birthdayIn(year, p.birthdayMonth, p.birthdayDay);
  if (date < today) date = birthdayIn(year + 1, p.birthdayMonth, p.birthdayDay);
  const inDays = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY);
  return { date, inDays };
}

/** Does `raw` (a task's person, a display name) name this person? Exact name/alias, or the start of one ("Priya" → "Priya Sharma"). */
export function nameMatches(p: Pick<Person, "name" | "aliases">, raw: string | null | undefined): boolean {
  if (!raw) return false;
  const n = norm(raw);
  if (n.length < 2) return false;
  return [p.name, ...p.aliases].map(norm).some((c) => c === n || c.startsWith(`${n} `));
}

// ---------- Calendar attendees (pure) ----------

/** Webmail and calendar-system domains: never looked up as a company. */
export const GENERIC_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.co.uk", "live.com", "msn.com", "yahoo.com", "yahoo.co.uk", "yahoo.co.in",
  "ymail.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "gmx.de", "gmx.net", "mail.com",
  "zoho.com", "zohomail.com", "yandex.com", "yandex.ru", "hey.com", "fastmail.com", "qq.com", "163.com", "126.com", "rediffmail.com", "tutanota.com",
  "web.de", "comcast.net", "verizon.net", "att.net", "duck.com",
]);
const SYSTEM_DOMAIN = /(^|\.)(calendar\.google\.com|resource\.calendar\.google\.com)$/;

export const emailDomain = (email: string | undefined) => (email?.includes("@") ? email.split("@").pop()!.toLowerCase() : null);

/** A company domain worth a web lookup: not webmail, not a calendar resource, not the user's own. */
export function isCompanyDomain(domain: string | null): domain is string {
  return Boolean(domain && domain.includes(".") && !GENERIC_DOMAINS.has(domain) && !SYSTEM_DOMAIN.test(domain));
}

export const attendeeLabel = (a: CalendarAttendee) => a.name?.trim() || a.email || "someone";
export const otherAttendees = (e: Pick<CalendarEventRow, "attendees">) => (e.attendees ?? []).filter((a) => !a.self && (a.email || a.name));
export const selfDeclined = (e: Pick<CalendarEventRow, "attendees">) => (e.attendees ?? []).some((a) => a.self && a.responseStatus === "declined");

/**
 * Should this event get a meeting brief? Timed, not cancelled, the user hasn't declined, and at least
 * one other person (an attendee who isn't the user) is invited.
 */
export function isMeetingWithOthers(e: Pick<CalendarEventRow, "attendees" | "allDay" | "status">): boolean {
  return !e.allDay && e.status !== "cancelled" && !selfDeclined(e) && otherAttendees(e).length > 0;
}

/** Match invitees to people: by email first, then by display name. Self is never included. */
export function matchAttendees<P extends Pick<Person, "name" | "aliases" | "emails">>(list: P[], attendees: CalendarAttendee[] | null | undefined): Array<{ attendee: CalendarAttendee; person: P | null }> {
  return (attendees ?? [])
    .filter((a) => !a.self && (a.email || a.name))
    .map((a) => {
      const email = a.email?.toLowerCase();
      const byEmail = email ? list.find((p) => p.emails.some((e) => e.toLowerCase() === email)) : undefined;
      const byName = byEmail ?? (a.name ? list.find((p) => [p.name, ...p.aliases].some((n) => norm(n) === norm(a.name!))) : undefined);
      return { attendee: a, person: byName ?? null };
    });
}

// ---------- CRUD ----------

export interface PersonInput {
  name: string;
  aliases?: string[];
  relationship?: string | null;
  notes?: string | null;
  emails?: string[];
  /** Days, or "weekly" / "every 2 weeks" / … (parseCadence). null clears. */
  cadence?: string | number | null;
  /** "March 4", "1990-03-04", … (parseBirthday). null clears. */
  birthday?: string | null;
  source?: string;
}

const cleanList = (xs: string[] | undefined, lower = false) =>
  xs === undefined ? undefined : [...new Set(xs.map((x) => (lower ? x.trim().toLowerCase() : x.trim().replace(/\s+/g, " "))).filter(Boolean))].slice(0, 20);

function checkText(...xs: Array<string | null | undefined>) {
  for (const x of xs) if (x && containsSecret(x)) throw new PeopleError("That looks like a password or key; it can't be saved on a person.");
}

function validEmails(xs: string[] | undefined) {
  for (const e of xs ?? []) if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new PeopleError(`"${e}" isn't an email address.`);
  return xs;
}

function fields(input: Partial<PersonInput>) {
  const out: Partial<typeof people.$inferInsert> = {};
  if (input.name !== undefined) {
    const name = input.name.trim().replace(/\s+/g, " ");
    if (name.length < 1 || name.length > 80) throw new PeopleError("A name is 1 to 80 characters.");
    out.name = name;
  }
  if (input.aliases !== undefined) out.aliases = cleanList(input.aliases);
  if (input.emails !== undefined) out.emails = validEmails(cleanList(input.emails, true));
  if (input.relationship !== undefined) out.relationship = input.relationship?.trim().slice(0, 120) || null;
  if (input.notes !== undefined) out.notes = input.notes?.trim().slice(0, 2000) || null;
  if (input.cadence !== undefined) out.cadenceDays = parseCadence(input.cadence);
  if (input.birthday !== undefined) {
    const b = input.birthday ? parseBirthday(input.birthday) : null;
    out.birthdayMonth = b?.month ?? null;
    out.birthdayDay = b?.day ?? null;
    out.birthdayYear = b?.year ?? null;
  }
  checkText(out.name, out.relationship, out.notes, ...(out.aliases ?? []));
  return out;
}

/** Active people (archived last when included), by name. */
export async function listPeople(db: DB, opts: { includeArchived?: boolean } = {}): Promise<Person[]> {
  const rows = await db.select().from(people).where(opts.includeArchived ? undefined : isNull(people.archivedAt)).orderBy(people.name);
  return rows.sort((a, b) => Number(Boolean(a.archivedAt)) - Number(Boolean(b.archivedAt)) || a.name.localeCompare(b.name));
}

/** People whose name or alias equals or starts with `query` (case-insensitive); exact matches first. */
export async function findPeople(db: DB, query: string, opts: { includeArchived?: boolean } = {}): Promise<Person[]> {
  const q = norm(query);
  if (!q) return [];
  const all = await listPeople(db, opts);
  const names = (p: Person) => [p.name, ...p.aliases].map(norm);
  const exact = all.filter((p) => names(p).includes(q));
  const prefix = all.filter((p) => !exact.includes(p) && names(p).some((n) => n.startsWith(q) || n.split(" ").some((w) => w.startsWith(q))));
  return [...exact, ...prefix];
}

/** A short id, a full id, or a name/alias that picks out exactly one person. */
export async function resolvePerson(db: DB, ref: string, opts: { includeArchived?: boolean } = {}): Promise<Person> {
  const r = ref.trim();
  if (/^[0-9a-f-]{4,36}$/i.test(r)) {
    const id = await resolveId(db, people, people.id, r).catch(() => null);
    if (id) {
      const [row] = await db.select().from(people).where(eq(people.id, id));
      if (row) return row;
    }
  }
  const found = await findPeople(db, r, { includeArchived: opts.includeArchived ?? true });
  const exact = found.filter((p) => [p.name, ...p.aliases].map(norm).includes(norm(r)));
  const pick = exact.length ? exact : found;
  if (pick.length === 0) throw new NotFoundError(`No one called "${ref}". Use list_people, or add_person to add them.`);
  const active = pick.filter((p) => !p.archivedAt);
  if (active.length === 1) return active[0]!;
  if (pick.length === 1) return pick[0]!;
  throw new AmbiguousIdError(`"${ref}" could be ${pick.slice(0, 5).map((p) => `${p.name} (${shortId(p.id)})`).join(", ")}; use the id.`);
}

/** Add someone. Adding a name that already exists (name or alias) returns the existing person, updated with any new details. */
export async function createPerson(db: DB, input: PersonInput, now: Date): Promise<Person> {
  const values = fields(input);
  if (!values.name) throw new PeopleError("A person needs a name.");
  const existing = (await findPeople(db, values.name)).find((p) => [p.name, ...p.aliases].map(norm).includes(norm(values.name!)));
  if (existing) {
    const { name: _n, ...rest } = input;
    const extra = Object.fromEntries(Object.entries(rest).filter(([k, v]) => v !== undefined && k !== "source"));
    return Object.keys(extra).length ? updatePerson(db, existing.id, extra, now) : existing;
  }
  const [row] = await db
    .insert(people)
    .values({ ...values, name: values.name, source: input.source ?? "chat", createdAt: now, updatedAt: now })
    .returning();
  return row!;
}

export async function updatePerson(db: DB, ref: string, patch: Partial<PersonInput>, now: Date): Promise<Person> {
  const p = await resolvePerson(db, ref);
  const values = fields(patch);
  if (!Object.keys(values).length) return p;
  const [row] = await db.update(people).set({ ...values, updatedAt: now }).where(eq(people.id, p.id)).returning();
  return row!;
}

/** Archive (never delete). Archived people get no nudges or matching; restore clears archived_at. */
export async function archivePerson(db: DB, ref: string, now: Date, restore = false): Promise<Person> {
  const p = await resolvePerson(db, ref);
  const [row] = await db.update(people).set({ archivedAt: restore ? null : (p.archivedAt ?? now), updatedAt: now }).where(eq(people.id, p.id)).returning();
  return row!;
}

/** Record contact with someone at `at`. Only moves forward: an older contact never overwrites a newer one. */
export async function touchPerson(db: DB, ref: string, at: Date, source: ContactSource): Promise<Person> {
  const p = await resolvePerson(db, ref);
  if (p.lastContactAt && p.lastContactAt >= at) return p;
  const [row] = await db.update(people).set({ lastContactAt: at, lastContactSource: source }).where(eq(people.id, p.id)).returning();
  return row!;
}

/** Touch the one active person a free-text name (a task's person) refers to; no-op when none or ambiguous. */
export async function touchByName(db: DB, name: string | null | undefined, at: Date, source: ContactSource): Promise<Person | null> {
  if (!name?.trim()) return null;
  const active = await listPeople(db);
  const exact = active.filter((p) => [p.name, ...p.aliases].map(norm).includes(norm(name)));
  const hits = exact.length ? exact : active.filter((p) => nameMatches(p, name));
  if (hits.length !== 1) return null;
  return touchPerson(db, hits[0]!.id, at, source);
}

/**
 * Calendar events that ended in the last 3 days (timed, not declined) count as contact with every
 * matched attendee. Idempotent: touch only moves forward. Returns how many people moved.
 */
export async function touchFromCalendar(db: DB, now: Date): Promise<number> {
  const events = await db
    .select()
    .from(calendarEvents)
    .where(and(isNotNull(calendarEvents.attendees), lte(calendarEvents.end, now), gt(calendarEvents.end, new Date(now.getTime() - 3 * DAY)), ne(calendarEvents.status, "cancelled")));
  if (!events.length) return 0;
  const list = await listPeople(db);
  let moved = 0;
  for (const e of events.sort((a, b) => a.end.getTime() - b.end.getTime())) {
    if (!isMeetingWithOthers(e)) continue;
    for (const { person } of matchAttendees(list, e.attendees)) {
      if (!person || (person.lastContactAt && person.lastContactAt >= e.end)) continue;
      const row = await touchPerson(db, person.id, e.end, "calendar");
      Object.assign(person, row);
      moved++;
    }
  }
  return moved;
}

/** Create people for names on promises and follow-ups that match no one yet (archived people included, so they aren't re-added). */
export async function backfillPeopleFromTasks(db: DB, now: Date, opts: { onlyIfEmpty?: boolean } = {}): Promise<Person[]> {
  // The one-off at startup: only while nobody has been added (archived people count), so it never re-adds.
  if (opts.onlyIfEmpty && (await db.select({ id: people.id }).from(people).limit(1)).length) return [];
  const rows = await db
    .selectDistinct({ person: tasks.person })
    .from(tasks)
    .where(and(isNotNull(tasks.person), inArray(tasks.kind, ["commitment", "follow_up"])));
  const everyone = await listPeople(db, { includeArchived: true });
  const created: Person[] = [];
  const seen = new Set<string>();
  for (const { person } of rows) {
    const name = person?.trim().replace(/\s+/g, " ");
    if (!name || name.length > 60 || seen.has(norm(name))) continue;
    seen.add(norm(name));
    if (everyone.some((p) => nameMatches(p, name))) continue;
    if (containsSecret(name)) continue;
    const p = await createPerson(db, { name, source: "tasks" }, now);
    everyone.push(p);
    created.push(p);
  }
  return created;
}

// ---------- What we know about someone ----------

const OPEN_STATUSES = ["inbox", "next", "scheduled", "waiting"] as const;

/** Open promises (commitments) and follow-ups that name this person. */
export async function openPromisesWith(db: DB, p: Pick<Person, "name" | "aliases">) {
  const rows = await db
    .select()
    .from(tasks)
    .where(and(isNotNull(tasks.person), inArray(tasks.kind, ["commitment", "follow_up"]), inArray(tasks.status, [...OPEN_STATUSES])))
    .orderBy(tasks.dueAt);
  return rows.filter((t) => nameMatches(p, t.person));
}

/** The user's own notes that mention this person (keyword search on name and aliases). */
export async function notesAbout(db: DB, p: Pick<Person, "name" | "aliases">, limit = 4) {
  const q = [p.name, ...p.aliases].map((n) => `"${n.replace(/"/g, "")}"`).join(" OR ");
  return (await searchNotes(db, q, { limit })).map((r) => r.note);
}

export interface PersonSummary extends Person {
  openPromises: number;
  /** Days past the cadence (> 0 = overdue); null without a cadence. */
  overdueDays: number | null;
  nextBirthday: { date: string; inDays: number } | null;
}

function overdueDaysFor(p: Person, now: Date): number | null {
  if (!p.cadenceDays) return null;
  const since = p.lastContactAt ?? p.createdAt;
  return Math.floor((now.getTime() - since.getTime()) / DAY) - p.cadenceDays;
}

/** The people list with what the dashboard and list_people show: open promises, overdue, next birthday. */
export async function peopleOverview(db: DB, now: Date, tz: string, opts: { includeArchived?: boolean } = {}): Promise<PersonSummary[]> {
  const list = await listPeople(db, opts);
  const open = await db
    .select({ person: tasks.person })
    .from(tasks)
    .where(and(isNotNull(tasks.person), inArray(tasks.kind, ["commitment", "follow_up"]), inArray(tasks.status, [...OPEN_STATUSES])));
  const today = localDate(now, tz);
  return list.map((p) => ({
    ...p,
    openPromises: open.filter((t) => nameMatches(p, t.person)).length,
    overdueDays: overdueDaysFor(p, now),
    nextBirthday: nextBirthday(p, today),
  }));
}

export async function personDossier(db: DB, ref: string) {
  const person = await resolvePerson(db, ref);
  const [promises, related] = await Promise.all([openPromisesWith(db, person), notesAbout(db, person, 5)]);
  return { person, promises, notes: related };
}

// ---------- Detectors (called from detectMatters) ----------

/** keep_in_touch: a cadence is overdue, or a birthday is today/tomorrow. Evidence: person id, when it fell due, overdue bucket / birthday date. */
export async function keepInTouchCandidates(db: DB, ctx: Pick<DayContext, "now" | "tz">): Promise<MatterCandidate[]> {
  const { now, tz } = ctx;
  const today = localDate(now, tz);
  const tomorrow = localDate(new Date(localToDate(today, "12:00", tz).getTime() + DAY), tz);
  const out: MatterCandidate[] = [];
  for (const p of await listPeople(db)) {
    const overdue = overdueDaysFor(p, now);
    if (overdue !== null && overdue > 0 && p.cadenceDays) {
      const since = p.lastContactAt ?? p.createdAt;
      const dueOn = localDate(new Date(since.getTime() + p.cadenceDays * DAY), tz);
      // Re-asks at most once per cadence period (min a week) while still overdue.
      const bucket = Math.floor(overdue / Math.max(7, p.cadenceDays));
      const days = overdue + p.cadenceDays;
      out.push({
        key: `keep_in_touch:${p.id}`,
        type: "keep_in_touch",
        impact: "low",
        deadline: null,
        evidence: { person: p.id, dueOn, bucket },
        summary: p.lastContactAt
          ? `It's been ${days} days since you were last in touch with ${p.name} (you wanted ${formatCadence(p.cadenceDays)})`
          : `You wanted to keep in touch with ${p.name} ${formatCadence(p.cadenceDays)}, and there's no contact logged yet`,
      });
    }
    const b = nextBirthday(p, today);
    if (b && (b.date === today || b.date === tomorrow)) {
      const when = b.date === today ? "today" : "tomorrow";
      // Already in touch today: no birthday nudge on the day.
      if (when === "today" && p.lastContactAt && p.lastContactAt >= localToDate(today, "00:00", tz)) continue;
      const impact: MatterImpact = when === "today" ? "medium" : "low";
      out.push({
        key: `keep_in_touch:${p.id}:birthday:${b.date.slice(0, 4)}`,
        type: "keep_in_touch",
        impact,
        deadline: localToDate(b.date, "23:59", tz),
        evidence: { person: p.id, birthday: b.date, when },
        summary: `${p.name}'s birthday is ${when} (${b.date})${p.birthdayYear ? `: turning ${Number(b.date.slice(0, 4)) - p.birthdayYear}` : ""}`,
      });
    }
  }
  return out;
}

/** The meeting-prep setting: minutes before (0 = off). */
export const meetingPrepMinutes = (settings: { meetingPrepMinutes?: number }) => settings.meetingPrepMinutes ?? DEFAULT_MEETING_PREP_MINUTES;

/** meeting_prep: a meeting with other people starts within `meetingPrepMinutes`. Evidence: event id + start; deadline = start. */
export async function meetingPrepCandidates(db: DB, ctx: Pick<DayContext, "now" | "tz" | "profile">): Promise<MatterCandidate[]> {
  const minutes = meetingPrepMinutes(ctx.profile.settings);
  if (minutes <= 0) return [];
  const { now, tz } = ctx;
  const events = await db
    .select()
    .from(calendarEvents)
    .where(and(gt(calendarEvents.start, now), lte(calendarEvents.start, new Date(now.getTime() + minutes * 60_000)), isNotNull(calendarEvents.attendees)));
  const list = await listPeople(db);
  return events.filter(isMeetingWithOthers).map((e) => {
    const names = matchAttendees(list, e.attendees).map(({ attendee, person }) => person?.name ?? attendeeLabel(attendee));
    const shown = names.slice(0, 4).join(", ") + (names.length > 4 ? ` and ${names.length - 4} more` : "");
    return {
      key: `meeting_prep:${e.id}`,
      type: "meeting_prep",
      impact: "medium" as const,
      deadline: e.start,
      evidence: { event: e.id, start: e.start },
      summary: `Meeting "${(e.summary ?? "Untitled").slice(0, 80)}" at ${formatLocalShort(e.start, tz)} with ${shown}`,
    };
  });
}

/** The event id a meeting_prep matter is about. */
export const meetingPrepEventId = (key: string) => (key.startsWith("meeting_prep:") ? key.slice("meeting_prep:".length) : null);
/** The person id a keep_in_touch matter is about. */
export const keepInTouchPersonId = (key: string) => (key.startsWith("keep_in_touch:") ? (key.split(":")[1] ?? null) : null);

// ---------- Meeting brief facts (code; the model writes the brief from these) ----------

export interface MeetingFacts {
  event: CalendarEventRow;
  attendees: Array<{
    label: string;
    email: string | null;
    internal: boolean;
    person: Person | null;
    promises: Array<{ id: string; title: string; kind: string; dueAt: Date | null }>;
  }>;
  notes: Array<{ id: string; title: string; body: string; createdAt: Date }>;
  mentions: Array<{ role: string; createdAt: Date; snippet: string }>;
  /** Company domains among the attendees (not webmail, not the user's own domain), for the optional web lookup. */
  companyDomains: string[];
}

/** Everything a brief may use, gathered in code: matched people, open promises, notes and recent conversation that mention them. */
export async function meetingFacts(db: DB, event: CalendarEventRow, now: Date): Promise<MeetingFacts> {
  const list = await listPeople(db);
  const matched = matchAttendees(list, event.attendees);
  const attendees = [];
  for (const { attendee, person } of matched) {
    const promises = person ? (await openPromisesWith(db, person)).map((t) => ({ id: t.id, title: t.title, kind: t.kind, dueAt: t.dueAt })) : [];
    attendees.push({ label: person?.name ?? attendeeLabel(attendee), email: attendee.email ?? null, internal: Boolean(attendee.internal), person, promises });
  }
  const known = matched.map((m) => m.person).filter((p): p is Person => p !== null);
  const terms = [...new Set(known.flatMap((p) => [p.name, ...p.aliases]))].slice(0, 8);
  const notesSeen = new Map<string, MeetingFacts["notes"][number]>();
  const mentions: MeetingFacts["mentions"] = [];
  if (terms.length) {
    const q = terms.map((n) => `"${n.replace(/"/g, "")}"`).join(" OR ");
    for (const r of await searchNotes(db, q, { limit: 4 })) notesSeen.set(r.note.id, { id: r.note.id, title: r.note.title, body: r.note.body.slice(0, 400), createdAt: r.note.createdAt });
    for (const m of await searchConversation(db, q, { from: new Date(now.getTime() - 60 * DAY), limit: 4 })) {
      mentions.push({ role: m.role, createdAt: m.createdAt, snippet: m.snippet });
    }
  }
  const companyDomains = [...new Set(matched.filter(({ attendee }) => !attendee.internal).map(({ attendee }) => emailDomain(attendee.email)).filter(isCompanyDomain))];
  return { event, attendees, notes: [...notesSeen.values()], mentions, companyDomains };
}

/** Facts beyond the invite itself (a matched person, a promise, a note or a mention). */
export const factsHaveContext = (f: MeetingFacts) => f.attendees.some((a) => a.person || a.promises.length) || f.notes.length > 0 || f.mentions.length > 0;

const day = (d: Date, tz: string) => localDate(d, tz);
/** "today" / "yesterday" / "9 days ago", in local calendar days. */
export const daysAgoLabel = (d: Date, now: Date, tz: string) => {
  const n = Math.round((Date.parse(`${localDate(now, tz)}T00:00:00Z`) - Date.parse(`${localDate(d, tz)}T00:00:00Z`)) / DAY);
  return n <= 0 ? "today" : n === 1 ? "yesterday" : `${n} days ago`;
};

/**
 * The facts as prompt text. Calendar text (title, location, attendee names), the user's notes and
 * conversation snippets are wrapped with untrusted(): invites and pasted notes can carry anyone's words.
 */
export function renderMeetingFacts(f: MeetingFacts, now: Date, tz: string): string {
  const e = f.event;
  const invite = [
    `Title: ${e.summary ?? "Untitled"}`,
    ...(e.location ? [`Location: ${e.location}`] : []),
    `Invitees: ${f.attendees.map((a) => (a.email && a.label !== a.email ? `${a.label} <${a.email}>` : a.label)).join(", ")}`,
  ].join("\n");
  const people = f.attendees.map((a) => {
    if (!a.person) return `• ${a.label}: not in the user's people list${a.internal ? " (same organisation as the user)" : ""}`;
    const p = a.person;
    const bits = [
      p.relationship ? `relationship: ${p.relationship}` : null,
      p.lastContactAt ? `last contact ${day(p.lastContactAt, tz)} (${daysAgoLabel(p.lastContactAt, now, tz)})` : "no contact logged",
      p.notes ? `user's note on them: ${p.notes}` : null,
      a.promises.length
        ? `open: ${a.promises.map((t) => `${t.kind === "commitment" ? "user promised" : "waiting on them for"} "${t.title}"${t.dueAt ? ` (due ${day(t.dueAt, tz)})` : ""}`).join("; ")}`
        : "no open promises",
    ].filter(Boolean);
    return `• ${p.name} [${shortId(p.id)}]: ${bits.join(" · ")}`;
  });
  const parts = [
    `Meeting starts ${e.start.toISOString()} (local day ${day(e.start, tz)})`,
    untrusted("calendar invite", invite),
    `People (from the user's own records):\n${people.join("\n")}`,
  ];
  if (f.notes.length) parts.push(untrusted("the user's notes", f.notes.map((n) => `• ${day(n.createdAt, tz)} ${n.title}: ${n.body}`).join("\n")));
  if (f.mentions.length) parts.push(untrusted("past conversation", f.mentions.map((m) => `• ${day(m.createdAt, tz)} ${m.role}: ${m.snippet}`).join("\n")));
  return parts.join("\n\n");
}

// ---------- Keep-in-touch nudge buttons (pp:<matter>:done|snooze|no) ----------

export async function answerKeepInTouch(db: DB, matterRef: string, action: string, now: Date): Promise<string> {
  const id = await resolveId(db, matters, matters.id, matterRef);
  const [m] = await db.select().from(matters).where(eq(matters.id, id));
  const personId = m ? keepInTouchPersonId(m.key) : null;
  if (!m || !personId) return "That nudge no longer exists.";
  const [p] = await db.select().from(people).where(eq(people.id, personId));
  if (action === "done") {
    if (p) await touchPerson(db, p.id, now, "nudge");
    await respondToMatter(db, id, "useful", now);
    await respondToMatter(db, id, "done", now);
    return p ? `✅ Logged: in touch with ${p.name}` : "✅ Done";
  }
  if (action === "snooze") {
    await respondToMatter(db, id, { snoozeMinutes: 7 * 24 * 60 }, now);
    return "⏰ I'll bring it back in a week";
  }
  await respondToMatter(db, id, "not_useful", now);
  await respondToMatter(db, id, "dismiss", now);
  return "Got it, fewer of these";
}

// ---------- Birthdays from confirmed memories (proposed; applied only when the user confirms) ----------

export interface BirthdayProposal {
  memoryId: string;
  memory: string;
  name: string;
  personId: string | null;
  birthday: string;
}

const NAME = String.raw`(\p{L}[\p{L}'-]*(?: \p{Lu}[\p{L}'-]*){0,2})`;
const BIRTHDAY_PATTERNS = [
  new RegExp(String.raw`(?<![\p{L}])${NAME}['’]s birthday is (?:on )?([^.;,\n]*?\d[^.;\n]*?)(?:[.;\n]|$)`, "u"),
  new RegExp(String.raw`(?<![\p{L}])${NAME} was born (?:on )?([^.;\n]+?)(?:[.;\n]|$)`, "u"),
  new RegExp(String.raw`(?<![\p{L}])${NAME}['’]s birthday:? ([^.;,\n]+)`, "u"),
];

/** Pull "<Name>'s birthday is <date>" out of one memory sentence (pure). */
export function birthdayFromText(text: string): { name: string; birthday: Birthday } | null {
  for (const re of BIRTHDAY_PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    // "sister Priya" → "Priya": drop leading lower-case words when a capitalised name follows.
    const words = m[1]!.trim().split(" ");
    const firstCap = words.findIndex((w) => /^\p{Lu}/u.test(w));
    const name = (firstCap > 0 ? words.slice(firstCap) : words).join(" ").replace(/^(my|our)$/i, "");
    if (!name) continue;
    const raw = m[2]!.replace(/\b(every year|each year)\b/i, "").trim();
    try {
      return { name, birthday: parseBirthday(raw) };
    } catch {
      continue;
    }
  }
  return null;
}

const birthdayString = (b: Birthday) => (b.year ? birthdayIn(b.year, b.month, b.day) : `${String(b.month).padStart(2, "0")}-${String(b.day).padStart(2, "0")}`);

/** Proposals only: confirmed `person` memories that state a birthday someone in the list doesn't have yet. Nothing is written. */
export async function birthdayProposals(db: DB, now: Date): Promise<BirthdayProposal[]> {
  const rows = await db
    .select()
    .from(insights)
    .where(and(eq(insights.kind, "person"), eq(insights.status, "confirmed"), isNull(insights.validTo)))
    .orderBy(desc(insights.createdAt));
  const list = await listPeople(db);
  const out: BirthdayProposal[] = [];
  for (const r of rows) {
    if (r.expiresAt && r.expiresAt < now) continue;
    const found = birthdayFromText(r.text);
    if (!found) continue;
    const hits = list.filter((p) => nameMatches(p, found.name));
    const person = hits.length === 1 ? hits[0]! : null;
    if (person?.birthdayMonth) continue;
    if (out.some((o) => norm(o.name) === norm(found.name))) continue;
    out.push({ memoryId: r.id, memory: r.text, name: person?.name ?? found.name, personId: person?.id ?? null, birthday: birthdayString(found.birthday) });
  }
  return out;
}

/** Apply proposals the user confirmed (by memory id); each must still be a current proposal. Creates the person when missing. */
export async function applyBirthdayProposals(db: DB, memoryIds: string[], now: Date): Promise<Person[]> {
  const current = await birthdayProposals(db, now);
  const out: Person[] = [];
  for (const ref of memoryIds) {
    const prop = current.find((c) => c.memoryId.startsWith(ref.trim().toLowerCase()));
    if (!prop) throw new PeopleError(`"${ref}" isn't one of the current birthday proposals. Run import_birthdays_from_memory without confirm_ids to list them.`);
    out.push(
      prop.personId
        ? await updatePerson(db, prop.personId, { birthday: prop.birthday }, now)
        : await createPerson(db, { name: prop.name, birthday: prop.birthday, source: "memory" }, now),
    );
  }
  return out;
}

// ---------- Upcoming meetings (dashboard card, meeting_brief) ----------

/** Timed, not-declined events with other people starting in [now, now + days], earliest first. */
export async function upcomingMeetings(db: DB, now: Date, days = 7, limit = 20): Promise<CalendarEventRow[]> {
  const rows = await db
    .select()
    .from(calendarEvents)
    .where(and(gt(calendarEvents.end, now), lte(calendarEvents.start, new Date(now.getTime() + days * DAY)), isNotNull(calendarEvents.attendees)))
    .orderBy(calendarEvents.start);
  return rows.filter(isMeetingWithOthers).slice(0, limit);
}
