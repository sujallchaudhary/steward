/**
 * Matters: the proactive engine's memory. Pattern adapted from nod's proactivity engine
 * (https://github.com/n8n-io/nod, docs/how-it-works/proactivity.md, Apache-2.0):
 *   - one record per matter (stable key), never a second one for a repeated signal
 *   - re-notify only when the evidence fingerprint changes, never because the user didn't reply
 *   - the model judges usefulness; code decides delivery (quiet hours, modes, snooze, budget)
 */
import { createHash } from "node:crypto";
import { and, eq, gte, inArray, isNotNull, lte, notInArray, or, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type MatterImpact, type ModeKind, matters, nudges } from "../db/schema.ts";
import { type QuietHours, isQuietTime, nextDeliveryTime } from "../planning/quiet.ts";
import { resolveId } from "./ids.ts";
import { completeTask } from "./tasks.ts";

export type Matter = typeof matters.$inferSelect;

export interface MatterCandidate {
  key: string;
  type: string;
  impact: MatterImpact;
  deadline?: Date | null;
  /** Only fields whose change is *material* (e.g. due date, status) — not timestamps. */
  evidence: Record<string, unknown>;
  summary: string;
  taskId?: string | null;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)]));
  }
  return value instanceof Date ? value.toISOString() : value;
}

export const hashEvidence = (evidence: Record<string, unknown>) =>
  createHash("sha256").update(JSON.stringify(stable(evidence))).digest("hex").slice(0, 16);

export type UpsertStatus = "new" | "changed" | "unchanged" | "closed";

/** Record a detector's candidate. Returns whether it needs (re)assessment. */
export async function upsertMatter(db: DB, c: MatterCandidate, now: Date): Promise<{ matter: Matter; status: UpsertStatus }> {
  const hash = hashEvidence(c.evidence);
  const [existing] = await db.select().from(matters).where(eq(matters.key, c.key));
  if (!existing) {
    const [row] = await db
      .insert(matters)
      .values({ key: c.key, type: c.type, impact: c.impact, deadline: c.deadline ?? null, evidenceHash: hash, summary: c.summary, taskId: c.taskId ?? null, nextCheck: now })
      .returning();
    return { matter: row!, status: "new" };
  }
  if (existing.evidenceHash === hash) {
    return { matter: existing, status: existing.state === "resolved" || existing.state === "dismissed" ? "closed" : "unchanged" };
  }
  // Material change: reopen (a dismissed matter returns only because its evidence changed).
  const stillSnoozed = existing.snoozedUntil && existing.snoozedUntil > now;
  const [row] = await db
    .update(matters)
    .set({
      evidenceHash: hash,
      summary: c.summary,
      impact: c.impact,
      deadline: c.deadline ?? null,
      state: stillSnoozed ? "snoozed" : "open",
      prepared: null,
      nextCheck: now,
    })
    .where(eq(matters.id, existing.id))
    .returning();
  return { matter: row!, status: "changed" };
}

/** Matters of `types` whose condition no longer holds (task done, follow-up answered) are resolved. */
export async function resolveMissing(db: DB, types: string[], activeKeys: string[]): Promise<number> {
  const conds = [inArray(matters.type, types), inArray(matters.state, ["open", "offered", "snoozed"] as const)];
  if (activeKeys.length) conds.push(notInArray(matters.key, activeKeys));
  const rows = await db.update(matters).set({ state: "resolved", nextCheck: null }).where(and(...conds)).returning({ id: matters.id });
  return rows.length;
}

export async function dueMatters(db: DB, now: Date, limit = 10): Promise<Matter[]> {
  return db
    .select()
    .from(matters)
    .where(and(inArray(matters.state, ["open", "snoozed"]), isNotNull(matters.nextCheck), lte(matters.nextCheck, now)))
    .orderBy(matters.nextCheck)
    .limit(limit);
}

export async function setPrepared(db: DB, id: string, prepared: string): Promise<void> {
  await db.update(matters).set({ prepared }).where(eq(matters.id, id));
}

export async function deferMatter(db: DB, id: string, until: Date): Promise<void> {
  await db.update(matters).set({ nextCheck: until }).where(eq(matters.id, id));
}

/** Assessed as not worth an interruption: keep it private, look again later (or never). */
export async function holdMatter(db: DB, id: string, recheckAt: Date | null): Promise<void> {
  await db.update(matters).set({ nextCheck: recheckAt }).where(eq(matters.id, id));
}

export async function markOffered(
  db: DB,
  matter: Matter,
  message: string,
  now: Date,
  telegramMessageId?: number,
): Promise<void> {
  await db.update(matters).set({ state: "offered", offeredAt: now, nextCheck: null, snoozedUntil: null }).where(eq(matters.id, matter.id));
  await db.insert(nudges).values({ matterId: matter.id, type: matter.type, matterKey: matter.key, message, sentAt: now, telegramMessageId });
}

export type MatterAction = "done" | "dismiss" | "useful" | "not_useful" | { snoozeMinutes: number };

export async function respondToMatter(db: DB, idOrPrefix: string, action: MatterAction, now: Date): Promise<Matter> {
  const id = await resolveId(db, matters, matters.id, idOrPrefix);
  const patch =
    typeof action === "object"
      ? { state: "snoozed" as const, snoozedUntil: new Date(now.getTime() + action.snoozeMinutes * 60_000), nextCheck: new Date(now.getTime() + action.snoozeMinutes * 60_000) }
      : action === "done"
        ? { state: "resolved" as const, nextCheck: null }
        : action === "dismiss"
          ? { state: "dismissed" as const, nextCheck: null }
          : { feedback: action };
  const [row] = await db.update(matters).set(patch).where(eq(matters.id, id)).returning();
  // Mirror the response on the latest nudge for this matter (feeds the weekly review).
  const response = typeof action === "object" ? "snoozed" : action === "done" || action === "useful" ? "accepted" : "dismissed";
  await db
    .update(nudges)
    .set({ response, respondedAt: now })
    .where(and(eq(nudges.matterId, id), sql`${nudges.respondedAt} is null`));
  return row!;
}

/**
 * The user's answer to a nudge, the same from a chat button, the dashboard or a chat request:
 * done also completes the linked task; not_useful records the feedback and dismisses it.
 */
export type MatterAnswer = "done" | "not_useful" | "dismiss" | { snoozeMinutes: number };

export async function answerMatter(db: DB, idOrPrefix: string, answer: MatterAnswer, now: Date): Promise<Matter> {
  const id = await resolveId(db, matters, matters.id, idOrPrefix);
  if (answer === "done") {
    const [m] = await db.select({ taskId: matters.taskId }).from(matters).where(eq(matters.id, id));
    if (m?.taskId) await completeTask(db, m.taskId, now);
    return respondToMatter(db, id, "done", now);
  }
  if (answer === "not_useful") {
    await respondToMatter(db, id, "not_useful", now);
    return respondToMatter(db, id, "dismiss", now);
  }
  return respondToMatter(db, id, answer, now);
}

/** Unsolicited messages sent since `since` (rituals and failure alerts excluded). */
export async function interruptsSince(db: DB, since: Date): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(nudges)
    .where(and(gte(nudges.sentAt, since), notInArray(nudges.type, ["ritual", "alert"])));
  return row?.n ?? 0;
}

/** How often this type was rejected recently ("fewer of these" learning). */
export async function rejectionRate(db: DB, type: string, since: Date): Promise<{ sent: number; rejected: number }> {
  const [row] = await db
    .select({
      sent: sql<number>`count(*)::int`,
      rejected: sql<number>`count(*) filter (where ${nudges.response} = 'dismissed')::int`,
    })
    .from(nudges)
    .where(and(eq(nudges.type, type), gte(nudges.sentAt, since)));
  const [notUseful] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(matters)
    .where(and(eq(matters.type, type), eq(matters.feedback, "not_useful"), gte(matters.updatedAt, since)));
  return { sent: row?.sent ?? 0, rejected: (row?.rejected ?? 0) + (notUseful?.n ?? 0) };
}

// ---------- Delivery policy (pure) ----------
export interface DeliveryInput {
  matter: Pick<Matter, "impact" | "deadline" | "snoozedUntil">;
  now: Date;
  tz: string;
  quiet: QuietHours;
  mode: { kind: ModeKind; until: Date | null } | null;
  interruptsToday: number;
  dailyBudget: number;
  /** Recent rejection stats for this matter type. */
  rejection: { sent: number; rejected: number };
  /** When the user's next day starts (for "try tomorrow"). */
  nextMorning: Date;
  /** The user switched this matter type off. */
  muted?: boolean;
}

export type Delivery = { action: "send" } | { action: "defer"; until: Date; reason: string } | { action: "hold"; reason: string };

/**
 * Should this matter interrupt the user now? Code, not the model, decides.
 * Urgent = high impact with a deadline before the blocking condition ends.
 */
export function decideDelivery(d: DeliveryInput): Delivery {
  const { matter, now } = d;
  const urgentBefore = (t: Date) => matter.impact === "high" && matter.deadline !== null && matter.deadline < t;

  if (d.muted && matter.impact !== "high") return { action: "hold", reason: "this kind of nudge is muted" };
  if (matter.snoozedUntil && matter.snoozedUntil > now) return { action: "defer", until: matter.snoozedUntil, reason: "snoozed" };

  if (d.mode) {
    const { kind, until } = d.mode;
    if (kind === "paused") return { action: "hold", reason: "proactivity paused" };
    if (kind === "off" || kind === "sleep") {
      const end = until ?? d.nextMorning;
      if (!urgentBefore(end)) return { action: "defer", until: end, reason: `user is ${kind}` };
    }
    if (kind === "focus" || kind === "break") {
      const end = until ?? new Date(now.getTime() + 60 * 60_000);
      if (!urgentBefore(end)) return { action: "defer", until: end, reason: `user is in ${kind}` };
    }
  }

  if (isQuietTime(d.quiet, d.tz, now)) {
    const end = nextDeliveryTime(d.quiet, d.tz, now) ?? d.nextMorning;
    if (!urgentBefore(end)) return { action: "defer", until: end, reason: "quiet hours" };
  }

  // "Fewer of these": a type rejected in most recent sends only gets through when high impact.
  if (d.rejection.sent >= 3 && d.rejection.rejected / d.rejection.sent >= 0.6 && matter.impact !== "high") {
    return { action: "hold", reason: "user often rejects this kind of nudge" };
  }

  if (d.interruptsToday >= d.dailyBudget && matter.impact !== "high") {
    return { action: "defer", until: d.nextMorning, reason: "daily interruption budget used" };
  }
  return { action: "send" };
}

export async function offeredMattersFor(db: DB, taskId: string): Promise<Matter[]> {
  return db.select().from(matters).where(and(eq(matters.taskId, taskId), or(eq(matters.state, "offered"), eq(matters.state, "open"))!));
}

/** Log a non-matter message (rituals) in the delivery log; `key` makes it idempotent per day. */
export async function logNudge(
  db: DB,
  n: { type: string; key: string; message: string; sentAt: Date; telegramMessageId?: number },
): Promise<void> {
  await db.insert(nudges).values({ type: n.type, matterKey: n.key, message: n.message, sentAt: n.sentAt, telegramMessageId: n.telegramMessageId });
}

export async function nudgeSent(db: DB, key: string): Promise<boolean> {
  const [row] = await db.select({ id: nudges.id }).from(nudges).where(eq(nudges.matterKey, key)).limit(1);
  return Boolean(row);
}

/** For the dashboard's proactive inbox: live matters first, then recent closed ones. */
export async function listMatters(db: DB, limit = 50): Promise<Matter[]> {
  return db
    .select()
    .from(matters)
    .orderBy(
      sql`case ${matters.state} when 'offered' then 0 when 'open' then 1 when 'snoozed' then 2 else 3 end`,
      sql`${matters.updatedAt} desc`,
    )
    .limit(limit);
}
