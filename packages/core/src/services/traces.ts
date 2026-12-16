/**
 * Traces: one row per agent turn (channel, route, model, tools called, tokens, cost, time, stop
 * reason, error), plus the user's 👍/👎 on the reply. They feed the Usage page (cost per message,
 * cache write vs read) and `npm run eval:from-trace` (turn a bad reply into an eval scenario).
 */
import { asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type TraceChannel, type TraceFeedback, type TraceTool, messages, traces } from "../db/schema.ts";
import { resolveId } from "./ids.ts";

export type Trace = typeof traces.$inferSelect;

export interface TraceRecord {
  channel?: TraceChannel;
  route: string;
  model?: string | null;
  userMessageId?: number | null;
  assistantMessageId?: number | null;
  tools?: TraceTool[];
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  durationMs?: number;
  stopReason?: string | null;
  retrieved?: string[];
  error?: string | null;
  /** When the turn started. */
  at: Date;
}

export async function recordTrace(db: DB, t: TraceRecord): Promise<Trace> {
  const { at, ...row } = t;
  const [saved] = await db
    .insert(traces)
    .values({ ...row, durationMs: Math.max(0, Math.round(row.durationMs ?? 0)), error: row.error?.slice(0, 2000) ?? null, createdAt: at })
    .returning();
  return saved!;
}

export async function listTraces(db: DB, limit = 50): Promise<Trace[]> {
  return db.select().from(traces).orderBy(desc(traces.createdAt)).limit(limit);
}

/** A trace by full id or unique prefix. */
export async function getTrace(db: DB, idOrPrefix: string): Promise<Trace> {
  const id = await resolveId(db, traces, traces.id, idOrPrefix);
  const [row] = await db.select().from(traces).where(eq(traces.id, id));
  return row!;
}

/** Traces behind these assistant messages (for showing 👍/👎 state in the chat). */
export async function tracesForMessages(db: DB, assistantMessageIds: number[]): Promise<Map<number, Pick<Trace, "id" | "feedback" | "feedbackNote">>> {
  if (!assistantMessageIds.length) return new Map();
  const rows = await db
    .select({ id: traces.id, mid: traces.assistantMessageId, feedback: traces.feedback, feedbackNote: traces.feedbackNote })
    .from(traces)
    .where(inArray(traces.assistantMessageId, assistantMessageIds));
  return new Map(rows.map((r) => [r.mid!, { id: r.id, feedback: r.feedback, feedbackNote: r.feedbackNote }]));
}

/** Rate a reply. `feedback: null` clears the rating. */
export async function setTraceFeedback(db: DB, idOrPrefix: string, f: { feedback: TraceFeedback | null; note?: string | null }, now: Date): Promise<Trace> {
  const id = await resolveId(db, traces, traces.id, idOrPrefix);
  const [row] = await db
    .update(traces)
    .set({ feedback: f.feedback, feedbackNote: f.feedback ? (f.note?.trim().slice(0, 1000) || null) : null, feedbackAt: f.feedback ? now : null })
    .where(eq(traces.id, id))
    .returning();
  return row!;
}

/** Per local day: turns, spend, cost per turn and the cache write/read split (for the Usage page). */
export async function traceStatsByDay(db: DB, since: Date, tz: string) {
  const day = sql<string>`to_char(${traces.createdAt} at time zone ${tz}::text, 'YYYY-MM-DD')`;
  const rows = await db
    .select({
      day,
      turns: sql<number>`count(*)::int`,
      costUsd: sql<number>`coalesce(sum(${traces.costUsd}), 0)::float8`,
      inputTokens: sql<number>`coalesce(sum(${traces.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${traces.outputTokens}), 0)::int`,
      cacheReadTokens: sql<number>`coalesce(sum(${traces.cacheReadTokens}), 0)::int`,
      cacheWriteTokens: sql<number>`coalesce(sum(${traces.cacheWriteTokens}), 0)::int`,
      thumbsUp: sql<number>`count(*) filter (where ${traces.feedback} = 'up')::int`,
      thumbsDown: sql<number>`count(*) filter (where ${traces.feedback} = 'down')::int`,
      errors: sql<number>`count(*) filter (where ${traces.error} is not null)::int`,
    })
    .from(traces)
    .where(gte(traces.createdAt, since))
    .groupBy(sql`1`)
    .orderBy(sql`1`);
  return rows.map((r) => ({ ...r, costPerTurn: r.turns ? r.costUsd / r.turns : 0 }));
}

/**
 * The conversation around a trace: up to `before` messages before its user message, the user
 * message itself and the reply. For turning a trace into an eval scenario.
 */
export async function traceConversation(db: DB, t: Trace, before = 6) {
  const anchor = t.userMessageId ?? t.assistantMessageId;
  if (!anchor) return { history: [], user: null, reply: null };
  const prior = await db
    .select()
    .from(messages)
    .where(lt(messages.id, anchor))
    .orderBy(desc(messages.id))
    .limit(before);
  const ids = [t.userMessageId, t.assistantMessageId].filter((x): x is number => typeof x === "number");
  const own = ids.length ? await db.select().from(messages).where(inArray(messages.id, ids)).orderBy(asc(messages.id)) : [];
  return {
    history: prior.reverse(),
    user: own.find((m) => m.id === t.userMessageId) ?? null,
    reply: own.find((m) => m.id === t.assistantMessageId) ?? null,
  };
}
