/**
 * The reflective heartbeat's data side (the beat itself is brain/src/heartbeat.ts): beat runs
 * (table `heartbeats`), the $0 gate, the change fingerprint and the "what changed since the last
 * beat" queries. Everything here is plain code; no model.
 *
 * Gate (all must hold, checked every observer tick): check-ins on · not paused/off/sleep/focus/break
 * · not quiet hours · no beat running · fewer than `maxBeatsPerDay` (≤ 6) beats today · ≥ 90 min
 * since the last beat · the change fingerprint differs from the last completed beat's.
 */
import { and, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, max, notInArray, or, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import {
  type HeartbeatOutcome,
  type ProfileSettings,
  activityBlocks,
  calendarEvents,
  dayPlans,
  heartbeats,
  llmUsage,
  matters,
  messages,
  modes,
  tasks,
  watchItems,
} from "../db/schema.ts";
import { isQuietTime } from "../planning/quiet.ts";
import { localToDate } from "../time.ts";
import type { CalendarEvent } from "./calendar.ts";
import { nextLocalDay } from "./calendar.ts";
import { hashEvidence } from "./matters.ts";
import type { Task } from "./tasks.ts";
import type { DayContext } from "./today.ts";

export type Heartbeat = typeof heartbeats.$inferSelect;

export const HEARTBEAT_MATTER_TYPE = "heartbeat";
export const HEARTBEAT_MAX_PER_DAY = 6;
export const HEARTBEAT_MIN_GAP_MIN = 90;
/** A beat still "running" after this long crashed; it no longer blocks the gate. */
const RUNNING_STALE_MIN = 15;
/** A finding not delivered within this long is stale (it was about "now"). */
const FINDING_TTL_H = 12;

export function heartbeatSettings(s: Pick<ProfileSettings, "reflectiveCheckins" | "maxBeatsPerDay">): { enabled: boolean; maxPerDay: number } {
  const maxPerDay = Math.round(s.maxBeatsPerDay ?? HEARTBEAT_MAX_PER_DAY);
  return { enabled: s.reflectiveCheckins ?? true, maxPerDay: Math.min(HEARTBEAT_MAX_PER_DAY, Math.max(1, Number.isFinite(maxPerDay) ? maxPerDay : HEARTBEAT_MAX_PER_DAY)) };
}

// ---------- Fingerprint ----------
/**
 * Cheap change signals (counts and max timestamps, a few indexed queries). The heartbeat's own
 * message is a proactive assistant message, so only the user's messages count; otherwise every
 * finding would trigger the next beat.
 */
export async function changeFingerprint(db: DB, ctx: DayContext): Promise<string> {
  const [msg] = await db.select({ n: count(), last: max(messages.id) }).from(messages).where(eq(messages.role, "user"));
  const [task] = await db.select({ n: count(), last: max(tasks.updatedAt) }).from(tasks);
  const [cal] = await db.select({ n: count(), last: max(calendarEvents.updatedAt) }).from(calendarEvents);
  const [mode] = await db.select({ n: count(), started: max(modes.startedAt), ended: max(modes.endedAt) }).from(modes);
  const [watch] = await db.select({ n: count(), last: max(watchItems.createdAt), archived: max(watchItems.archivedAt) }).from(watchItems);
  const blocksEnded = ctx.plan?.schedule?.blocks.filter((b) => b.end <= ctx.minuteNow).length ?? 0;
  return hashEvidence({
    day: ctx.day,
    msg: [msg?.n ?? 0, msg?.last ?? 0],
    task: [task?.n ?? 0, task?.last ?? null],
    cal: [cal?.n ?? 0, cal?.last ?? null],
    mode: [mode?.n ?? 0, mode?.started ?? null, mode?.ended ?? null],
    watch: [watch?.n ?? 0, watch?.last ?? null, watch?.archived ?? null],
    plan: ctx.plan ? [ctx.plan.id, ctx.plan.version] : null,
    blocksEnded,
  });
}

// ---------- Gate ----------
export type GateResult =
  | { run: true; fingerprint: string; /** Start of the last completed beat (null = first one). */ since: Date | null }
  | { run: false; reason: string };

export async function heartbeatGate(db: DB, ctx: DayContext): Promise<GateResult> {
  const { now } = ctx;
  const settings = heartbeatSettings(ctx.profile.settings);
  if (!settings.enabled) return { run: false, reason: "off" };
  if (ctx.mode && ["paused", "off", "sleep", "focus", "break"].includes(ctx.mode.kind)) return { run: false, reason: `mode ${ctx.mode.kind}` };
  if (isQuietTime(ctx.profile.settings.quietHours, ctx.tz, now)) return { run: false, reason: "quiet hours" };

  const [running] = await db
    .select({ id: heartbeats.id })
    .from(heartbeats)
    .where(and(isNull(heartbeats.finishedAt), gt(heartbeats.startedAt, new Date(now.getTime() - RUNNING_STALE_MIN * 60_000))))
    .limit(1);
  if (running) return { run: false, reason: "running" };

  const dayStart = localToDate(ctx.day, "00:00", ctx.tz);
  const [today] = await db
    .select({ n: count() })
    .from(heartbeats)
    .where(and(gte(heartbeats.startedAt, dayStart), inArray(heartbeats.outcome, ["silent", "finding", "error"])));
  if ((today?.n ?? 0) >= settings.maxPerDay) return { run: false, reason: "daily limit" };

  // Spacing counts every recorded beat, including allowance skips (so a skip isn't retried every tick).
  const [last] = await db.select().from(heartbeats).orderBy(desc(heartbeats.startedAt)).limit(1);
  if (last && now.getTime() - last.startedAt.getTime() < HEARTBEAT_MIN_GAP_MIN * 60_000) return { run: false, reason: "too soon" };

  const fingerprint = await changeFingerprint(db, ctx);
  const [done] = await db
    .select()
    .from(heartbeats)
    .where(inArray(heartbeats.outcome, ["silent", "finding"]))
    .orderBy(desc(heartbeats.startedAt))
    .limit(1);
  if (done?.fingerprint === fingerprint) return { run: false, reason: "nothing changed" };
  return { run: true, fingerprint, since: done?.startedAt ?? null };
}

// ---------- Beat rows ----------
export async function startHeartbeat(db: DB, fingerprint: string, now: Date): Promise<Heartbeat> {
  const [row] = await db.insert(heartbeats).values({ startedAt: now, fingerprint }).returning();
  return row!;
}

export async function finishHeartbeat(
  db: DB,
  id: string,
  r: { outcome: HeartbeatOutcome; costUsd?: number; summary?: string | null; matterId?: string | null },
  now: Date,
): Promise<void> {
  await db
    .update(heartbeats)
    .set({ outcome: r.outcome, finishedAt: now, costUsd: r.costUsd ?? 0, summary: r.summary?.slice(0, 500) ?? null, matterId: r.matterId ?? null })
    .where(eq(heartbeats.id, id));
}

/** Gate passed but there was no room in the allowance: logged so the dashboard shows it and spacing applies. */
export async function recordSkippedHeartbeat(db: DB, fingerprint: string, reason: string, now: Date): Promise<Heartbeat> {
  const [row] = await db.insert(heartbeats).values({ startedAt: now, finishedAt: now, fingerprint, outcome: "skipped", summary: reason }).returning();
  return row!;
}

export async function recentHeartbeats(db: DB, limit = 20): Promise<Heartbeat[]> {
  return db.select().from(heartbeats).orderBy(desc(heartbeats.startedAt)).limit(limit);
}

/** Beats that used a model call since `since` (what the daily limit counts). */
export async function heartbeatsSince(db: DB, since: Date): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(heartbeats)
    .where(and(gte(heartbeats.startedAt, since), inArray(heartbeats.outcome, ["silent", "finding", "error"])));
  return row?.n ?? 0;
}

/** Newest llm_usage id (the beat's cost is the heartbeat-route usage after it). */
export async function lastUsageId(db: DB): Promise<number> {
  const [row] = await db.select({ id: max(llmUsage.id) }).from(llmUsage);
  return Number(row?.id ?? 0);
}

export async function usageCostAfter(db: DB, afterId: number, route: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${llmUsage.costUsd}), 0)::float8` })
    .from(llmUsage)
    .where(and(gt(llmUsage.id, afterId), eq(llmUsage.route, route)));
  return Number(row?.total ?? 0);
}

/** Heartbeat findings are about "now": undelivered after 12 h, or past their deadline, they're resolved. */
export async function expireHeartbeatMatters(db: DB, now: Date): Promise<number> {
  const rows = await db
    .update(matters)
    .set({ state: "resolved", nextCheck: null })
    .where(
      and(
        eq(matters.type, HEARTBEAT_MATTER_TYPE),
        inArray(matters.state, ["open", "snoozed"]),
        or(lt(matters.createdAt, new Date(now.getTime() - FINDING_TTL_H * 3_600_000)), lt(matters.deadline, now)),
      ),
    )
    .returning({ id: matters.id });
  return rows.length;
}

/** Recent heartbeat findings (any state), so the model doesn't raise the same thing again. */
export async function recentHeartbeatMatters(db: DB, since: Date) {
  return db
    .select({ key: matters.key, summary: matters.summary, state: matters.state, createdAt: matters.createdAt })
    .from(matters)
    .where(and(eq(matters.type, HEARTBEAT_MATTER_TYPE), gte(matters.createdAt, since)))
    .orderBy(desc(matters.createdAt))
    .limit(5);
}

// ---------- What changed since the last beat ----------
export interface HeartbeatChanges {
  tasks: Array<{ task: Task; change: "new" | "done" | "dropped" | "updated" }>;
  events: CalendarEvent[];
  /** Timetable blocks that ended since the last beat, and whether their item was marked done. */
  blocksEnded: Array<{ title: string; start: number; end: number; done: boolean }>;
  /** The timetable was reshuffled (a block slipped) since the last beat. */
  reshuffles: number;
}

export async function heartbeatChanges(db: DB, ctx: DayContext, since: Date): Promise<HeartbeatChanges> {
  const changed = await db.select().from(tasks).where(gt(tasks.updatedAt, since)).orderBy(desc(tasks.updatedAt)).limit(8);
  const events = await db
    .select()
    .from(calendarEvents)
    .where(and(gt(calendarEvents.updatedAt, since), gte(calendarEvents.end, ctx.now), lte(calendarEvents.start, new Date(ctx.now.getTime() + 7 * 86_400_000))))
    .orderBy(calendarEvents.start)
    .limit(5);
  const dayStart = localToDate(ctx.day, "00:00", ctx.tz);
  const sinceMinute = since < dayStart ? -1 : Math.floor((since.getTime() - dayStart.getTime()) / 60_000);
  const doneTitles = new Set(ctx.completedToday.map((c) => c.title));
  const blocksEnded = (ctx.plan?.schedule?.blocks ?? [])
    .filter((b) => b.kind !== "lunch" && b.kind !== "free" && b.end > sinceMinute && b.end <= ctx.minuteNow)
    .map((b) => ({ title: b.title, start: b.start, end: b.end, done: doneTitles.has(b.title) }));
  const [reshuffles] = await db
    .select({ n: count() })
    .from(dayPlans)
    .where(and(eq(dayPlans.date, ctx.day), gt(dayPlans.createdAt, since), sql`${dayPlans.rationale} like 'auto-reshuffle:%'`));
  return {
    tasks: changed.map((t) => ({
      task: t,
      change: t.createdAt > since ? "new" : t.status === "done" ? "done" : t.status === "dropped" ? "dropped" : "updated",
    })),
    events,
    blocksEnded,
    reshuffles: reshuffles?.n ?? 0,
  };
}

/** Last tracked activity on each of the previous `nights` evenings (18:00 → 05:00 next day), oldest first. */
export async function recentNights(db: DB, ctx: DayContext, nights = 3): Promise<Array<{ day: string; last: Date | null }>> {
  const out: Array<{ day: string; last: Date | null }> = [];
  for (let i = nights; i >= 1; i--) {
    const day = nextLocalDay(ctx.day, -i);
    const [row] = await db
      .select({ last: max(activityBlocks.end) })
      .from(activityBlocks)
      .where(
        and(
          gte(activityBlocks.start, localToDate(day, "18:00", ctx.tz)),
          lt(activityBlocks.start, localToDate(nextLocalDay(day), "05:00", ctx.tz)),
          gt(activityBlocks.seconds, 60),
        ),
      );
    out.push({ day, last: row?.last ?? null });
  }
  return out;
}

/** Open promises (commitments) due in the next `days` local days, soonest first. */
export async function upcomingPromises(db: DB, ctx: DayContext, days = 7, limit = 4): Promise<Task[]> {
  return db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.kind, "commitment"),
        notInArray(tasks.status, ["done", "dropped"]),
        isNotNull(tasks.dueAt),
        gt(tasks.dueAt, ctx.now),
        lte(tasks.dueAt, localToDate(nextLocalDay(ctx.day, days), "23:59", ctx.tz)),
      ),
    )
    .orderBy(tasks.dueAt)
    .limit(limit);
}
