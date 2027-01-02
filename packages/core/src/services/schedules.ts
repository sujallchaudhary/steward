/**
 * Schedules: background work that runs at a time ("every weekday at 9, check my attendance and
 * tell me only what changed"). The timing is data (`Timing`); when it next runs is always computed
 * here in code (`nextRunAfter`), never by the model.
 *
 * Run ledger (same idea as reminders):
 * - `claimDueSchedules` moves `next_run_at` to the next occurrence with one compare-and-set UPDATE
 *   per schedule (… WHERE next_run_at = <the due value> RETURNING) BEFORE anything runs, so two
 *   overlapping ticks can never both claim the same occurrence. One-time schedules go inactive.
 * - Catch-up after downtime: up to MISSED_GRACE_MIN late still runs; older occurrences are skipped
 *   (a failed task "missed while Steward was off" records it) and the next one is scheduled.
 * - `recordRunOutcome` keeps the baseline (last reported result, only for non-quiet runs) and the
 *   failure counter: FAILURE_PAUSE_AFTER failed runs in a row pause the schedule.
 * Never deleted: archived.
 */
import { TZDate } from "@date-fns/tz";
import { and, asc, desc, eq, inArray, isNull, lte } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type RecurrenceRuleJson, SCHEDULE_TIERS, type ScheduleTier, type Timing, agentTasks, schedules } from "../db/schema.ts";
import { type RecurrenceRule, nextOccurrence, parseRecurrence } from "../planning/recurrence.ts";
import { canonicalTimezone, isValidTimezone, localDate, localToDate, parseUserDateTime } from "../time.ts";
import { type AgentTask, createAgentTask, finishAgentTask } from "./agent-tasks.ts";
import { NotFoundError, resolveId } from "./ids.ts";
import { getProfile } from "./profile.ts";

export type Schedule = typeof schedules.$inferSelect;
export type { Timing, ScheduleTier };

/** More than this late (Steward was off): skipped and recorded as missed. */
export const MISSED_GRACE_MIN = 120;
/** This many failed runs in a row pause the schedule (and raise one alert). */
export const FAILURE_PAUSE_AFTER = 3;
export const MISSED_ERROR = "missed while Steward was off";
/** Typical cost of one run before a schedule has history (for the monthly estimate). */
export const TYPICAL_RUN_USD: Record<ScheduleTier, number> = { main: 0.05, fast: 0.005 };
const MAX_NAME = 80;
const MAX_INSTRUCTION = 4000;
const MAX_QUOTE = 2000;
const MAX_AHEAD_DAYS = 2 * 366;
const minutes = (n: number) => n * 60_000;

export class ScheduleError extends Error {}

// ---------- Timing (pure) ----------

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const intIn = (n: unknown, lo: number, hi: number): n is number => typeof n === "number" && Number.isInteger(n) && n >= lo && n <= hi;

/** A recurrence rule as JSON (or the compact string form, "weekdays", "weekly:MO,TH/2"), checked. */
export function parseRule(input: unknown): RecurrenceRuleJson {
  if (typeof input === "string") {
    try {
      return parseRecurrence(input);
    } catch (err) {
      throw new ScheduleError((err as Error).message);
    }
  }
  const r = input as Partial<Record<string, unknown>> | null;
  const bad = (why: string): never => {
    throw new ScheduleError(`Invalid repeat rule: ${why}.`);
  };
  if (!r || typeof r !== "object") return bad("expected a rule");
  const interval = r.interval ?? 1;
  if (!intIn(interval, 1, 52)) return bad("interval must be a whole number from 1 to 52");
  switch (r.type) {
    case "daily":
    case "monthly_last_day":
      return { type: r.type, interval };
    case "weekly": {
      const days = r.weekdays;
      if (!Array.isArray(days) || !days.length || !days.every((d) => intIn(d, 0, 6))) return bad("weekly needs weekdays (0 = Sunday … 6 = Saturday)");
      return { type: "weekly", interval, weekdays: [...new Set(days as number[])].sort((a, b) => a - b) };
    }
    case "monthly":
      if (!intIn(r.monthDay, 1, 31)) return bad("monthDay must be 1–31");
      return { type: "monthly", interval, monthDay: r.monthDay };
    case "monthly_weekday":
      if (!intIn(r.weekday, 0, 6) || !intIn(r.weekOfMonth, 1, 5)) return bad("monthly_weekday needs weekday 0–6 and weekOfMonth 1–5");
      return { type: "monthly_weekday", interval, weekday: r.weekday, weekOfMonth: r.weekOfMonth };
    default:
      return bad(`unknown type "${String(r.type)}"`);
  }
}

/**
 * Check and normalise a timing. `once.at` may be an ISO instant or a local "YYYY-MM-DDTHH:mm" (read
 * in `tz`); it is stored as a UTC ISO string. A recurring rule may be given as JSON or as the compact
 * string form. `now` given: a one-time run must be in the future (and within two years).
 */
export function normalizeTiming(input: unknown, tz: string, now?: Date): Timing {
  const t = input as Partial<Record<string, unknown>> | null;
  if (!t || typeof t !== "object") throw new ScheduleError("Say when it runs: once at a time, or a repeat rule and a time.");
  if (t.kind === "once") {
    if (typeof t.at !== "string" || !t.at.trim()) throw new ScheduleError("A one-time schedule needs `at` (e.g. 2027-01-05T09:00).");
    const s = t.at.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new ScheduleError(`"${s}" has no time. Use YYYY-MM-DDTHH:mm.`);
    let at: Date;
    try {
      at = parseUserDateTime(s, tz);
    } catch (err) {
      throw new ScheduleError((err as Error).message);
    }
    if (Number.isNaN(at.getTime())) throw new ScheduleError("That time isn't valid.");
    if (now && at.getTime() <= now.getTime()) throw new ScheduleError("That time has already passed. Pick a time in the future.");
    if (now && at.getTime() > now.getTime() + MAX_AHEAD_DAYS * 86_400_000) throw new ScheduleError("That's too far ahead (up to two years).");
    return { kind: "once", at: at.toISOString() };
  }
  if (t.kind === "recurring") {
    const time = typeof t.time === "string" ? t.time.trim().replace(/^(\d):/, "0$1:") : "";
    if (!HHMM.test(time)) throw new ScheduleError('A repeating schedule needs a local time "HH:MM" (24-hour).');
    return { kind: "recurring", rule: parseRule(t.rule), time };
  }
  throw new ScheduleError('Timing kind must be "once" or "recurring".');
}

/** Local calendar date arithmetic on "yyyy-MM-dd" strings (no timezone involved). */
function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + n)).toISOString().slice(0, 10);
}

/** Does this local date match the rule's pattern (ignoring its interval)? */
function dayMatches(rule: RecurrenceRuleJson, day: string): boolean {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  switch (rule.type) {
    case "daily":
      return true;
    case "weekly":
      return rule.weekdays.includes(new Date(Date.UTC(y, m - 1, d)).getUTCDay());
    case "monthly":
      return d === Math.min(rule.monthDay, dim);
    case "monthly_last_day":
      return d === dim;
    case "monthly_weekday": {
      const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
      let target = 1 + ((rule.weekday - first + 7) % 7) + (rule.weekOfMonth - 1) * 7;
      if (target > dim) target -= 7; // "5th Friday" in a month with four: the last one
      return d === target;
    }
  }
}

const localHHMM = (when: Date, tz: string) => {
  const l = new TZDate(when, tz);
  return `${String(l.getHours()).padStart(2, "0")}:${String(l.getMinutes()).padStart(2, "0")}`;
};

/**
 * The first run strictly after `after` (pure). One-time: its instant if still ahead, else null.
 * Recurring: the first local day on or after `after`'s day that matches the rule, at `time` in `tz`
 * (so 09:00 stays 09:00 local across DST changes). For rules with an interval ("every 2 weeks"),
 * when `after` is itself an occurrence the cadence continues from it (recurrence.ts
 * `nextOccurrence`); otherwise the first matching day starts it.
 */
export function nextRunAfter(timing: Timing, tz: string, after: Date): Date | null {
  if (timing.kind === "once") {
    const at = new Date(timing.at);
    return at.getTime() > after.getTime() ? at : null;
  }
  const { rule, time } = timing;
  const startDay = localDate(after, tz);
  if (rule.interval > 1 && dayMatches(rule, startDay) && localHHMM(after, tz) === time && after.getUTCSeconds() === 0 && after.getUTCMilliseconds() === 0) {
    return nextOccurrence(rule as RecurrenceRule, after, tz);
  }
  for (let i = 0; i <= 400; i++) {
    const day = addDays(startDay, i);
    if (!dayMatches(rule, day)) continue;
    const at = localToDate(day, time, tz);
    if (at.getTime() > after.getTime()) return at;
  }
  return null;
}

/** The next occurrence after `occurrence` that is also after `now` (missed ones are skipped, not stacked). */
export function advanceTiming(timing: Timing, tz: string, occurrence: Date, now: Date): Date | null {
  let next = nextRunAfter(timing, tz, occurrence);
  for (let guard = 0; next && next.getTime() <= now.getTime() && guard < 1000; guard++) next = nextRunAfter(timing, tz, next);
  return next;
}

/** The next `n` runs of a schedule (from its stored next run). Empty when paused, archived or done. */
export function nextRuns(s: Pick<Schedule, "timing" | "tz" | "nextRunAt" | "active" | "archivedAt">, n = 3): Date[] {
  if (!s.active || s.archivedAt || !s.nextRunAt) return [];
  const out = [s.nextRunAt];
  while (out.length < n) {
    const next = nextRunAfter(s.timing, s.tz, out[out.length - 1]!);
    if (!next) break;
    out.push(next);
  }
  return out;
}

/** How many runs fall in the 30 days after `now` (for the monthly cost estimate). */
export function runsPerMonth(timing: Timing, tz: string, now: Date): number {
  const end = now.getTime() + 30 * 86_400_000;
  let count = 0;
  for (let next = nextRunAfter(timing, tz, now); next && next.getTime() <= end && count < 1000; next = nextRunAfter(timing, tz, next)) count++;
  return count;
}

// ---------- Service ----------

export interface NewScheduleInput {
  name: string;
  instruction: string;
  /** Verbatim owner words (permissions are bound to them). */
  ownerQuote: string;
  /** See `normalizeTiming`. */
  timing: unknown;
  tier?: ScheduleTier;
  reportOnlyChanges?: boolean;
  /** Default: the owner's profile timezone. */
  tz?: string;
}

const clean = (s: string | undefined | null, field: string, max: number): string => {
  const v = (s ?? "").trim();
  if (!v) throw new ScheduleError(`${field} can't be empty.`);
  if (v.length > max) throw new ScheduleError(`Keep the ${field.toLowerCase()} under ${max} characters.`);
  return v;
};

async function estimateMonthly(db: DB, s: Pick<Schedule, "id" | "timing" | "tz" | "tier">, now: Date, recentOnly = true): Promise<number> {
  const runs = runsPerMonth(s.timing, s.tz, now);
  let perRun = TYPICAL_RUN_USD[s.tier];
  if (recentOnly) {
    const recent = await db
      .select({ costUsd: agentTasks.costUsd })
      .from(agentTasks)
      .where(and(eq(agentTasks.scheduleId, s.id), inArray(agentTasks.status, ["done", "failed"])))
      .orderBy(desc(agentTasks.createdAt))
      .limit(10);
    const paid = recent.filter((r) => r.costUsd > 0);
    if (paid.length) perRun = paid.reduce((a, r) => a + r.costUsd, 0) / paid.length;
  }
  return Math.round(runs * perRun * 100) / 100;
}

export async function createSchedule(db: DB, now: Date, input: NewScheduleInput): Promise<Schedule> {
  const name = clean(input.name, "Name", MAX_NAME);
  const instruction = clean(input.instruction, "Instruction", MAX_INSTRUCTION);
  const ownerQuote = clean(input.ownerQuote, "Owner quote", MAX_QUOTE);
  const tz = canonicalTimezone(input.tz ?? (await getProfile(db)).timezone);
  if (!isValidTimezone(tz)) throw new ScheduleError(`Unknown timezone "${tz}".`);
  const tier = input.tier ?? "main";
  if (!SCHEDULE_TIERS.includes(tier)) throw new ScheduleError(`Tier must be ${SCHEDULE_TIERS.join(" or ")}.`);
  const timing = normalizeTiming(input.timing, tz, now);
  const nextRunAt = nextRunAfter(timing, tz, now);
  if (!nextRunAt) throw new ScheduleError("That schedule never runs. Check the rule and time.");
  const [row] = await db
    .insert(schedules)
    .values({
      name,
      instruction,
      ownerQuote,
      timing,
      tz,
      nextRunAt,
      tier,
      reportOnlyChanges: input.reportOnlyChanges ?? false,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const est = await estimateMonthly(db, row!, now, false);
  const [withEst] = await db.update(schedules).set({ estMonthlyUsd: est }).where(eq(schedules.id, row!.id)).returning();
  return withEst!;
}

export async function getSchedule(db: DB, idOrPrefix: string): Promise<Schedule> {
  const id = await resolveId(db, schedules, schedules.id, idOrPrefix);
  const [row] = await db.select().from(schedules).where(eq(schedules.id, id));
  if (!row) throw new NotFoundError(`No schedule with id "${idOrPrefix}"`);
  return row;
}

export async function listSchedules(db: DB, opts: { includeArchived?: boolean } = {}): Promise<Schedule[]> {
  return db
    .select()
    .from(schedules)
    .where(opts.includeArchived ? undefined : isNull(schedules.archivedAt))
    .orderBy(desc(schedules.active), asc(schedules.nextRunAt), asc(schedules.createdAt));
}

export interface SchedulePatch {
  name?: string;
  instruction?: string;
  ownerQuote?: string;
  timing?: unknown;
  tier?: ScheduleTier;
  reportOnlyChanges?: boolean;
  /** false = pause (by the owner), true = resume (failures reset, next run from now). */
  active?: boolean;
}

export async function updateSchedule(db: DB, now: Date, idOrPrefix: string, patch: SchedulePatch): Promise<Schedule> {
  const s = await getSchedule(db, idOrPrefix);
  if (s.archivedAt) throw new ScheduleError("That schedule is archived.");
  const set: Partial<typeof schedules.$inferInsert> = { updatedAt: now };
  if (patch.name !== undefined) set.name = clean(patch.name, "Name", MAX_NAME);
  if (patch.instruction !== undefined) set.instruction = clean(patch.instruction, "Instruction", MAX_INSTRUCTION);
  if (patch.ownerQuote !== undefined) set.ownerQuote = clean(patch.ownerQuote, "Owner quote", MAX_QUOTE);
  if (patch.tier !== undefined) {
    if (!SCHEDULE_TIERS.includes(patch.tier)) throw new ScheduleError(`Tier must be ${SCHEDULE_TIERS.join(" or ")}.`);
    set.tier = patch.tier;
  }
  if (patch.reportOnlyChanges !== undefined) {
    set.reportOnlyChanges = patch.reportOnlyChanges;
    if (!patch.reportOnlyChanges) set.baseline = null;
  }
  const timing = patch.timing !== undefined ? normalizeTiming(patch.timing, s.tz, now) : s.timing;
  const active = patch.active ?? s.active;
  if (patch.timing !== undefined) set.timing = timing;
  if (patch.active === false) {
    set.active = false;
    set.pausedReason = s.active ? "Paused by you" : s.pausedReason;
  } else if (patch.active === true || (patch.timing !== undefined && active)) {
    const next = nextRunAfter(timing, s.tz, now);
    if (!next) throw new ScheduleError(timing.kind === "once" ? "That time has already passed. Pick a time in the future." : "That schedule never runs.");
    Object.assign(set, { active: true, nextRunAt: next });
    if (patch.active === true && !s.active) Object.assign(set, { consecutiveFailures: 0, pausedReason: null });
  } else if (patch.timing !== undefined) {
    set.nextRunAt = nextRunAfter(timing, s.tz, now);
  }
  const [row] = await db.update(schedules).set(set).where(eq(schedules.id, s.id)).returning();
  if (patch.timing !== undefined || patch.tier !== undefined) {
    const [withEst] = await db.update(schedules).set({ estMonthlyUsd: await estimateMonthly(db, row!, now) }).where(eq(schedules.id, s.id)).returning();
    return withEst!;
  }
  return row!;
}

export async function pauseSchedule(db: DB, now: Date, idOrPrefix: string, reason = "Paused by you"): Promise<Schedule> {
  const s = await getSchedule(db, idOrPrefix);
  if (s.archivedAt) throw new ScheduleError("That schedule is archived.");
  const [row] = await db.update(schedules).set({ active: false, pausedReason: reason, updatedAt: now }).where(eq(schedules.id, s.id)).returning();
  return row!;
}

export async function resumeSchedule(db: DB, now: Date, idOrPrefix: string): Promise<Schedule> {
  return updateSchedule(db, now, idOrPrefix, { active: true });
}

export async function archiveSchedule(db: DB, now: Date, idOrPrefix: string): Promise<Schedule> {
  const s = await getSchedule(db, idOrPrefix);
  if (s.archivedAt) return s;
  const [row] = await db.update(schedules).set({ active: false, archivedAt: now, nextRunAt: null, updatedAt: now }).where(eq(schedules.id, s.id)).returning();
  return row!;
}

/** Runs of a schedule, newest first. */
export async function scheduleRuns(db: DB, scheduleId: string, limit = 20): Promise<AgentTask[]> {
  return db.select().from(agentTasks).where(eq(agentTasks.scheduleId, scheduleId)).orderBy(desc(agentTasks.createdAt)).limit(limit);
}

// ---------- Run ledger (schedules-due job) ----------

export interface ClaimedRun {
  /** The schedule after the claim (next_run_at already moved on). */
  schedule: Schedule;
  /** The occurrence that was due. */
  occurrence: Date;
  /** More than 10 minutes late (after downtime). */
  late: boolean;
}

export interface MissedRun {
  schedule: Schedule;
  occurrence: Date;
  /** The failed task recording the miss. */
  task: AgentTask;
}

/**
 * Claim due schedules before anything runs. For each due row, one compare-and-set UPDATE moves
 * `next_run_at` to the next occurrence (WHERE next_run_at still equals the due value), so a
 * concurrent tick that read the same row claims nothing. One-time schedules become inactive.
 * Occurrences more than MISSED_GRACE_MIN late are skipped and recorded as a failed task
 * ("missed while Steward was off"); that does not count as a failure of the schedule.
 */
export async function claimDueSchedules(db: DB, now: Date, limit = 10): Promise<{ runs: ClaimedRun[]; missed: MissedRun[] }> {
  const due = await db
    .select()
    .from(schedules)
    .where(and(eq(schedules.active, true), isNull(schedules.archivedAt), lte(schedules.nextRunAt, now)))
    .orderBy(asc(schedules.nextRunAt))
    .limit(limit);
  const runs: ClaimedRun[] = [];
  const missed: MissedRun[] = [];
  for (const s of due) {
    const occurrence = s.nextRunAt!;
    const next = advanceTiming(s.timing, s.tz, occurrence, now);
    const [claimed] = await db
      .update(schedules)
      .set({ nextRunAt: next, active: next !== null, updatedAt: now })
      .where(and(eq(schedules.id, s.id), eq(schedules.active, true), isNull(schedules.archivedAt), eq(schedules.nextRunAt, occurrence)))
      .returning();
    if (!claimed) continue; // another tick got it first
    if (now.getTime() - occurrence.getTime() > minutes(MISSED_GRACE_MIN)) {
      const t = await createAgentTask(db, now, {
        title: s.name,
        goal: s.instruction,
        origin: "schedule",
        scheduleId: s.id,
        ownerQuote: s.ownerQuote,
      });
      const task = (await finishAgentTask(db, now, t.id, { status: "failed", error: MISSED_ERROR, costUsd: 0 })) ?? t;
      missed.push({ schedule: claimed, occurrence, task });
      continue;
    }
    runs.push({ schedule: claimed, occurrence, late: now.getTime() - occurrence.getTime() > minutes(10) });
  }
  return { runs, missed };
}

export interface RunOutcome {
  schedule: Schedule;
  /** This run paused the schedule (it just hit FAILURE_PAUSE_AFTER failures in a row). */
  paused: boolean;
}

/**
 * Book a finished run on its schedule: last run and task, the baseline (only a non-quiet result
 * replaces it), and the failure counter. `countFailure: false` for failures that aren't the
 * schedule's fault (budget refused, skipped). Stopped runs change neither counter nor baseline.
 */
export async function recordRunOutcome(
  db: DB,
  now: Date,
  scheduleId: string,
  task: Pick<AgentTask, "id" | "status" | "result" | "quiet" | "error" | "finishedAt">,
  opts: { countFailure?: boolean } = {},
): Promise<RunOutcome> {
  const s = await getSchedule(db, scheduleId);
  const set: Partial<typeof schedules.$inferInsert> = { lastRunAt: task.finishedAt ?? now, lastTaskId: task.id, updatedAt: now };
  let paused = false;
  if (task.status === "done") {
    set.consecutiveFailures = 0;
    if (!task.quiet && task.result) set.baseline = task.result;
  } else if (task.status === "failed" && opts.countFailure !== false) {
    const failures = s.consecutiveFailures + 1;
    set.consecutiveFailures = failures;
    if (failures >= FAILURE_PAUSE_AFTER && s.active && !s.archivedAt) {
      paused = true;
      set.active = false;
      set.pausedReason = `Paused after ${failures} failed runs in a row${task.error ? `: ${task.error.slice(0, 200)}` : ""}`;
    }
  }
  const [row] = await db.update(schedules).set(set).where(eq(schedules.id, s.id)).returning();
  const [withEst] = await db.update(schedules).set({ estMonthlyUsd: await estimateMonthly(db, row!, now) }).where(eq(schedules.id, s.id)).returning();
  return { schedule: withEst!, paused };
}
