/**
 * Reminders: "remind me at 5pm" fires at 5pm. Unlike tasks and nudges, a reminder never goes
 * through the interruption budget, the decider, quiet hours or the model: the user asked for that
 * minute. The reminders job (apps/server/src/jobs.ts) claims due rows atomically and records a
 * small run ledger on each one (claimed_at → delivered_at, attempts, last_error).
 *
 * Delivery rules:
 * - A claim sets status "sent" and claimed_at BEFORE dispatch; delivered_at is set after. A claim
 *   that never got delivered_at (crash mid-send) has an unknown outcome: it is flagged and left for
 *   the user, never re-sent automatically.
 * - Catch-up after downtime: up to LATE_GRACE_MIN late it is still sent (marked late); older ones
 *   become "missed" and the next morning brief mentions them.
 * - Recurring reminders keep one row per occurrence; the next occurrence is created when the
 *   current one is claimed (or missed), so a failed send never ends the series.
 */
import { randomUUID } from "node:crypto";
import { TZDate } from "@date-fns/tz";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type ReminderKind, type ReminderStatus, reminders, tasks } from "../db/schema.ts";
import { advancePast, nextOccurrence, parseRecurrence } from "../planning/recurrence.ts";
import { localDate, localToDate, parseUserDateTime } from "../time.ts";
import { NotFoundError, resolveId } from "./ids.ts";
import { getProfile } from "./profile.ts";

export type Reminder = typeof reminders.$inferSelect;

/** Late by at most this much after downtime: still sent, marked "(late)". Older: missed. */
export const LATE_GRACE_MIN = 120;
/** Sent this much after fire_at counts as late (the job runs every minute; a little jitter is normal). */
export const LATE_LABEL_MIN = 10;
/** A claim this old without delivered_at has an unknown outcome. */
export const UNKNOWN_AFTER_MIN = 10;
/** Sends that failed with a definite "not delivered" error are retried up to this many attempts. */
export const MAX_ATTEMPTS = 3;
const MAX_AHEAD_DAYS = 2 * 366;
const MAX_TEXT = 500;

const minutes = (n: number) => n * 60_000;

export class ReminderError extends Error {}

/**
 * When a reminder fires, from what the user (or the model) said. `when` is a local time in the
 * profile timezone: "17:00" (today, or tomorrow if that has passed), "2026-12-17T17:00",
 * "2026-12-17 17:00", or ISO with an offset. `inMinutes` is relative to now.
 */
export function parseReminderTime(input: { when?: string | null; inMinutes?: number | null }, now: Date, tz: string): Date {
  if (input.inMinutes != null) {
    const n = input.inMinutes;
    if (!Number.isInteger(n) || n < 1) throw new ReminderError("in_minutes must be a whole number of minutes, at least 1.");
    return new Date(Math.floor(now.getTime() / 1000) * 1000 + minutes(n));
  }
  const s = input.when?.trim();
  if (!s) throw new ReminderError("Say when: a local time like 2026-12-17T17:00, or a number of minutes from now.");
  const clock = s.match(/^(\d{1,2}):(\d{2})$/);
  if (clock) {
    const [h, m] = [Number(clock[1]), Number(clock[2])];
    if (h > 23 || m > 59) throw new ReminderError(`"${s}" isn't a time of day.`);
    const hhmm = `${String(h).padStart(2, "0")}:${clock[2]}`;
    const today = localToDate(localDate(now, tz), hhmm, tz);
    return today > now ? today : localToDate(localDate(new Date(now.getTime() + 86_400_000), tz), hhmm, tz);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new ReminderError(`"${s}" has no time. Reminders fire at a minute: use YYYY-MM-DDTHH:mm.`);
  try {
    return parseUserDateTime(s, tz);
  } catch (err) {
    throw new ReminderError((err as Error).message);
  }
}

/** For "every Monday and Thursday at 9" starting on a Saturday: the first time that matches the rule. */
function alignToRule(fireAt: Date, recurrence: string, tz: string): Date {
  const rule = parseRecurrence(recurrence);
  if (rule.type !== "weekly" || rule.weekdays.includes(new TZDate(fireAt, tz).getDay())) return fireAt;
  const l = new TZDate(fireAt, tz);
  const hhmm = `${String(l.getHours()).padStart(2, "0")}:${String(l.getMinutes()).padStart(2, "0")}`;
  for (let i = 1; i <= 7; i++) {
    const next = localToDate(localDate(new Date(fireAt.getTime() + i * 86_400_000), tz), hhmm, tz);
    if (rule.weekdays.includes(new TZDate(next, tz).getDay())) return next;
  }
  return nextOccurrence(rule, fireAt, tz);
}

export interface ReminderInput {
  text: string;
  /** Local time (see parseReminderTime). One of when / inMinutes / fireAt. */
  when?: string | null;
  inMinutes?: number | null;
  fireAt?: Date;
  recurrence?: string | null;
  /** Full id or short-id prefix of a related task. */
  taskId?: string | null;
  kind?: ReminderKind;
}

export async function createReminder(db: DB, input: ReminderInput, now: Date): Promise<Reminder> {
  const text = input.text?.trim() ?? "";
  if (!text) throw new ReminderError("Say what to remind you about.");
  if (text.length > MAX_TEXT) throw new ReminderError(`Keep the reminder under ${MAX_TEXT} characters.`);
  const tz = (await getProfile(db)).timezone;
  let fireAt = input.fireAt ?? parseReminderTime(input, now, tz);
  if (Number.isNaN(fireAt.getTime())) throw new ReminderError("That time isn't valid.");
  const recurrence = input.recurrence?.trim() || null;
  if (recurrence) {
    try {
      fireAt = alignToRule(fireAt, recurrence, tz);
    } catch (err) {
      throw new ReminderError((err as Error).message);
    }
  }
  if (fireAt.getTime() <= now.getTime()) throw new ReminderError("That time has already passed. Pick a time in the future.");
  if (fireAt.getTime() > now.getTime() + MAX_AHEAD_DAYS * 86_400_000) throw new ReminderError("That's too far ahead (up to two years).");
  const taskId = input.taskId ? await resolveId(db, tasks, tasks.id, input.taskId) : null;
  const id = randomUUID();
  const [row] = await db
    .insert(reminders)
    .values({ id, text, fireAt, recurrence, seriesId: recurrence ? id : null, taskId, kind: input.kind ?? "message", createdAt: now })
    .returning();
  return row!;
}

export async function getReminder(db: DB, idOrPrefix: string): Promise<Reminder> {
  const id = await resolveId(db, reminders, reminders.id, idOrPrefix);
  const [row] = await db.select().from(reminders).where(eq(reminders.id, id));
  if (!row) throw new NotFoundError(`No reminder with id "${idOrPrefix}"`);
  return row;
}

export async function listReminders(db: DB, opts: { statuses?: ReminderStatus[]; since?: Date; limit?: number } = {}): Promise<Reminder[]> {
  const where = and(
    opts.statuses?.length ? inArray(reminders.status, opts.statuses) : undefined,
    opts.since ? gte(reminders.fireAt, opts.since) : undefined,
  );
  const pendingOnly = opts.statuses?.length === 1 && opts.statuses[0] === "pending";
  return db
    .select()
    .from(reminders)
    .where(where)
    .orderBy(pendingOnly ? asc(reminders.fireAt) : desc(reminders.fireAt))
    .limit(opts.limit ?? 50);
}

/** Dashboard: everything still to come, and what fired (or didn't) in the last week. */
export async function reminderOverview(db: DB, now: Date): Promise<{ upcoming: Reminder[]; recent: Reminder[] }> {
  const [upcoming, recent] = await Promise.all([
    listReminders(db, { statuses: ["pending"], limit: 100 }),
    listReminders(db, { statuses: ["sent", "done", "cancelled", "missed"], since: new Date(now.getTime() - 7 * 86_400_000), limit: 30 }),
  ]);
  return { upcoming, recent };
}

/** Cancel a pending reminder; for a recurring one, every future occurrence too. */
export async function cancelReminder(db: DB, idOrPrefix: string): Promise<{ reminder: Reminder; cancelled: number }> {
  const r = await getReminder(db, idOrPrefix);
  // A recurring occurrence cancels the series (its future occurrence); a one-off or snoozed copy only itself.
  const target =
    r.recurrence && r.seriesId
      ? and(eq(reminders.seriesId, r.seriesId), eq(reminders.status, "pending"), isNotNull(reminders.recurrence))
      : and(eq(reminders.id, r.id), eq(reminders.status, "pending"));
  const rows = await db.update(reminders).set({ status: "cancelled" }).where(target).returning();
  if (!rows.length) throw new ReminderError(`That reminder is already ${r.status}; nothing left to cancel.`);
  return { reminder: rows.find((x) => x.id === r.id) ?? rows[0]!, cancelled: rows.length };
}

/** Mark a fired reminder handled ("Done"). */
export async function completeReminder(db: DB, idOrPrefix: string, now: Date): Promise<Reminder> {
  const r = await getReminder(db, idOrPrefix);
  if (r.status === "done" || r.status === "cancelled") throw new ReminderError(`That reminder is already ${r.status}.`);
  const [row] = await db
    .update(reminders)
    .set({ status: "done", deliveredAt: r.deliveredAt ?? (r.status === "pending" ? null : now) })
    .where(and(eq(reminders.id, r.id), inArray(reminders.status, ["pending", "sent", "missed"])))
    .returning();
  if (!row) throw new ReminderError("That reminder was already handled.");
  return row;
}

/**
 * Snooze to `until`. A pending reminder just moves. A fired (or missed) one is marked done and a
 * one-off copy is scheduled, so the ledger keeps what happened and a recurring series isn't doubled.
 */
export async function snoozeReminder(db: DB, idOrPrefix: string, until: Date, now: Date): Promise<Reminder> {
  if (until.getTime() <= now.getTime()) throw new ReminderError("Snooze to a time in the future.");
  const r = await getReminder(db, idOrPrefix);
  if (r.status === "pending") {
    const [row] = await db.update(reminders).set({ fireAt: until }).where(and(eq(reminders.id, r.id), eq(reminders.status, "pending"))).returning();
    if (row) return row;
  }
  if (r.status !== "sent" && r.status !== "missed") throw new ReminderError(`That reminder is already ${r.status}.`);
  const closed = await db
    .update(reminders)
    .set({ status: "done" })
    .where(and(eq(reminders.id, r.id), inArray(reminders.status, ["sent", "missed"])))
    .returning({ id: reminders.id });
  if (!closed.length) throw new ReminderError("That reminder was already handled.");
  const [copy] = await db
    .insert(reminders)
    .values({ text: r.text, fireAt: until, recurrence: null, seriesId: r.seriesId ?? r.id, taskId: r.taskId, kind: r.kind, createdAt: now })
    .returning();
  return copy!;
}

/**
 * Move a reminder to `until`. One-offs (and fired ones) behave like a snooze. For a pending occurrence
 * of a repeating reminder, by default only this occurrence moves: a one-off copy goes to the new time
 * and the series carries on at its usual time. `wholeSeries` moves the series instead (its cadence
 * continues from the new time).
 */
export async function moveReminder(db: DB, idOrPrefix: string, until: Date, now: Date, opts: { wholeSeries?: boolean } = {}): Promise<{ reminder: Reminder; next: Reminder | null }> {
  if (until.getTime() <= now.getTime()) throw new ReminderError("Move it to a time in the future.");
  const r = await getReminder(db, idOrPrefix);
  if (!(r.recurrence && r.status === "pending") || opts.wholeSeries) return { reminder: await snoozeReminder(db, r.id, until, now), next: null };
  const skipped = await db
    .update(reminders)
    .set({ status: "cancelled", lastError: `moved to ${until.toISOString()} (this occurrence only)` })
    .where(and(eq(reminders.id, r.id), eq(reminders.status, "pending")))
    .returning();
  if (!skipped.length) throw new ReminderError("That reminder just fired or changed; check list_reminders.");
  const [copy] = await db
    .insert(reminders)
    .values({ text: r.text, fireAt: until, recurrence: null, seriesId: r.seriesId ?? r.id, taskId: r.taskId, kind: r.kind, createdAt: now })
    .returning();
  const next = await scheduleNext(db, skipped[0]!, now);
  return { reminder: copy!, next };
}

/** "Tomorrow": the same local time as the reminder's original time, on the day after today. */
export function tomorrowSameTime(fireAt: Date, now: Date, tz: string): Date {
  const l = new TZDate(fireAt, tz);
  const hhmm = `${String(l.getHours()).padStart(2, "0")}:${String(l.getMinutes()).padStart(2, "0")}`;
  return localToDate(localDate(new Date(now.getTime() + 86_400_000), tz), hhmm, tz);
}

// ---------- Run ledger (used by the reminders job) ----------

/** Reminders past the catch-up window → missed. Recurring ones get their next occurrence. */
export async function expireOverdue(db: DB, now: Date): Promise<Reminder[]> {
  const rows = await db
    .update(reminders)
    .set({ status: "missed", claimedAt: now, lastError: "missed: Steward wasn't running at the time" })
    .where(and(eq(reminders.status, "pending"), lt(reminders.fireAt, new Date(now.getTime() - minutes(LATE_GRACE_MIN)))))
    .returning();
  for (const r of rows) await scheduleNext(db, r, now);
  return rows;
}

/**
 * Atomically claim due reminders (status pending → sent, claimed_at = now, attempts + 1) before
 * anything is sent. Overlapping runs can't claim the same row: the UPDATE re-checks status under
 * the row lock. Recurring ones get their next occurrence right away.
 */
export async function claimDue(db: DB, now: Date, limit = 25): Promise<Reminder[]> {
  const oldest = new Date(now.getTime() - minutes(LATE_GRACE_MIN));
  const due = db
    .select({ id: reminders.id })
    .from(reminders)
    .where(and(eq(reminders.status, "pending"), lte(reminders.fireAt, now), gte(reminders.fireAt, oldest)))
    .orderBy(asc(reminders.fireAt))
    .limit(limit)
    .for("update", { skipLocked: true });
  const rows = await db
    .update(reminders)
    .set({ status: "sent", claimedAt: now, deliveredAt: null, attempts: sql`${reminders.attempts} + 1`, lastError: null })
    .where(and(inArray(reminders.id, due), eq(reminders.status, "pending")))
    .returning();
  rows.sort((a, b) => a.fireAt.getTime() - b.fireAt.getTime());
  for (const r of rows) await scheduleNext(db, r, now);
  return rows;
}

/** Create the next occurrence of a recurring reminder (once per series). */
export async function scheduleNext(db: DB, r: Reminder, now: Date): Promise<Reminder | null> {
  if (!r.recurrence) return null;
  const seriesId = r.seriesId ?? r.id;
  const [existing] = await db
    .select({ id: reminders.id })
    .from(reminders)
    .where(and(eq(reminders.seriesId, seriesId), eq(reminders.status, "pending"), isNotNull(reminders.recurrence), ne(reminders.id, r.id)))
    .limit(1);
  if (existing) return null;
  const tz = (await getProfile(db)).timezone;
  let fireAt: Date;
  try {
    fireAt = advancePast(parseRecurrence(r.recurrence), r.fireAt, now, tz);
  } catch {
    return null;
  }
  const [row] = await db
    .insert(reminders)
    .values({ text: r.text, fireAt, recurrence: r.recurrence, seriesId, taskId: r.taskId, kind: r.kind, createdAt: now })
    .returning();
  return row!;
}

/** The send went through. `silent`: a prompt reminder that had nothing to report (status done). */
export async function markDelivered(db: DB, id: string, now: Date, opts: { silent?: boolean; note?: string } = {}): Promise<void> {
  await db
    .update(reminders)
    .set({ deliveredAt: now, lastError: opts.note ?? null, ...(opts.silent && { status: "done" as const }) })
    .where(and(eq(reminders.id, id), eq(reminders.status, "sent"), isNull(reminders.deliveredAt)));
}

/** Claimed but deliberately not sent (e.g. the previous prompt run was still going): done, with the reason. */
export async function markSkipped(db: DB, id: string, reason: string): Promise<void> {
  await db
    .update(reminders)
    .set({ status: "done", lastError: reason.slice(0, 500) })
    .where(and(eq(reminders.id, id), eq(reminders.status, "sent"), isNull(reminders.deliveredAt)));
}

/**
 * The send failed. `retry` only when the channel said for sure nothing was delivered: then it goes
 * back to pending (next run tries again) while attempts and the catch-up window allow. Otherwise
 * it's missed, with the error kept.
 */
export async function markFailed(db: DB, id: string, error: string, now: Date, opts: { retry?: boolean } = {}): Promise<ReminderStatus> {
  const [r] = await db.select().from(reminders).where(eq(reminders.id, id));
  if (!r || r.status !== "sent" || r.deliveredAt) return r?.status ?? "missed";
  const canRetry = opts.retry && r.attempts < MAX_ATTEMPTS && r.fireAt.getTime() >= now.getTime() - minutes(LATE_GRACE_MIN);
  const status: ReminderStatus = canRetry ? "pending" : "missed";
  await db
    .update(reminders)
    .set({ status, lastError: error.slice(0, 500) })
    .where(and(eq(reminders.id, id), eq(reminders.status, "sent"), isNull(reminders.deliveredAt)));
  return status;
}

/**
 * Claims that never got delivered_at (the process died mid-send): flag them once, so they show in
 * the dashboard and the log. They are never re-sent automatically.
 */
export async function flagUnknownOutcomes(db: DB, now: Date): Promise<Reminder[]> {
  return db
    .update(reminders)
    .set({ lastError: "outcome unknown: Steward stopped while sending; not re-sent" })
    .where(
      and(
        eq(reminders.status, "sent"),
        isNull(reminders.deliveredAt),
        isNull(reminders.lastError),
        lt(reminders.claimedAt, new Date(now.getTime() - minutes(UNKNOWN_AFTER_MIN))),
      ),
    )
    .returning();
}

/** Another occurrence of the same reminder is still being worked on (a prompt run in flight). */
export async function runInProgress(db: DB, r: Reminder): Promise<boolean> {
  if (!r.seriesId) return false;
  const [row] = await db
    .select({ id: reminders.id })
    .from(reminders)
    .where(and(eq(reminders.seriesId, r.seriesId), ne(reminders.id, r.id), eq(reminders.status, "sent"), isNull(reminders.deliveredAt), isNull(reminders.lastError)))
    .limit(1);
  return Boolean(row);
}

/** Reminders that were marked missed since `since` (for the morning brief). */
export async function missedRemindersSince(db: DB, since: Date): Promise<Reminder[]> {
  return db
    .select()
    .from(reminders)
    .where(and(eq(reminders.status, "missed"), gte(reminders.claimedAt, since)))
    .orderBy(asc(reminders.fireAt))
    .limit(20);
}

export const isLate = (r: Pick<Reminder, "fireAt">, now: Date) => now.getTime() - r.fireAt.getTime() > minutes(LATE_LABEL_MIN);
