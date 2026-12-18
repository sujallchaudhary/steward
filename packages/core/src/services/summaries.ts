/**
 * Conversation continuity: rolling checkpoints and day summaries (table `conversation_summaries`).
 *
 * The text that feeds a summary comes only from `summarySource`: user and assistant *chat* turns,
 * with anything wrapped as untrusted removed. Proactive sends (briefs, digests with feed titles),
 * tool output and web content never reach it, so a summary can't launder external text into the
 * state snapshot (memory-poisoning control).
 */
import { and, asc, desc, eq, gt, gte, inArray, lt, lte, sql, type SQL } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type SummaryKind, conversationSummaries, messages } from "../db/schema.ts";
import { stripImageNotes } from "./guardrails.ts";

export type ConversationSummary = typeof conversationSummaries.$inferSelect;

const UNTRUSTED_BLOCK = /<untrusted_content\b[^>]*>[\s\S]*?(?:<\/untrusted_content>|$)/gi;

/** Removes every untrusted block (an unclosed one runs to the end of the text) and image descriptions. */
export function stripUntrusted(text: string): string {
  return stripImageNotes(text.replace(UNTRUSTED_BLOCK, "[external content omitted]"));
}

export interface SourceMessage {
  id: number;
  role: "user" | "assistant";
  content: string;
  createdAt: Date;
}

/**
 * Chat turns for a summary, oldest first: user + assistant, `source = chat` only, untrusted blocks
 * stripped. Filter by id (`afterId` exclusive, `uptoId` inclusive) and/or time (`from` inclusive,
 * `to` exclusive). `latest` returns the newest `limit` instead of the oldest.
 */
export async function summarySource(
  db: DB,
  opts: { afterId?: number; uptoId?: number; from?: Date; to?: Date; limit?: number; latest?: boolean } = {},
): Promise<SourceMessage[]> {
  const conds: SQL[] = [eq(messages.source, "chat"), inArray(messages.role, ["user", "assistant"])];
  if (opts.afterId !== undefined) conds.push(gt(messages.id, opts.afterId));
  if (opts.uptoId !== undefined) conds.push(lte(messages.id, opts.uptoId));
  if (opts.from) conds.push(gte(messages.createdAt, opts.from));
  if (opts.to) conds.push(lt(messages.createdAt, opts.to));
  const rows = await db
    .select({ id: messages.id, role: messages.role, content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .where(and(...conds))
    .orderBy(opts.latest ? desc(messages.id) : asc(messages.id))
    .limit(opts.limit ?? 200);
  if (opts.latest) rows.reverse();
  return rows.map((r) => ({ ...r, content: stripUntrusted(r.content) }));
}

export async function saveSummary(
  db: DB,
  input: { kind: SummaryKind; fromMessageId: number; toMessageId: number; day?: string | null; content: string },
  now = new Date(),
): Promise<ConversationSummary> {
  const [row] = await db
    .insert(conversationSummaries)
    .values({ ...input, day: input.day ?? null, createdAt: now })
    .returning();
  return row!;
}

export async function latestCheckpoint(db: DB): Promise<ConversationSummary | undefined> {
  const [row] = await db
    .select()
    .from(conversationSummaries)
    .where(eq(conversationSummaries.kind, "checkpoint"))
    .orderBy(desc(conversationSummaries.toMessageId), desc(conversationSummaries.id))
    .limit(1);
  return row;
}

/** The most recent `limit` day summaries, newest first. */
export async function recentDaySummaries(db: DB, limit = 3): Promise<ConversationSummary[]> {
  return db
    .select()
    .from(conversationSummaries)
    .where(eq(conversationSummaries.kind, "day"))
    .orderBy(desc(conversationSummaries.day))
    .limit(limit);
}

export async function daySummaryFor(db: DB, day: string): Promise<ConversationSummary | undefined> {
  const [row] = await db.select().from(conversationSummaries).where(eq(conversationSummaries.day, day)).limit(1);
  return row;
}

/** Messages (any source) after an id: how far the conversation has moved past a checkpoint. */
export async function messagesAfter(db: DB, afterId: number): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(messages).where(gt(messages.id, afterId));
  return row?.n ?? 0;
}

/** Summaries matching a query (websearch syntax), best first, with a highlighted snippet. For `recall`. */
export async function searchSummaries(db: DB, query: string, opts: { from?: Date; to?: Date; limit?: number } = {}) {
  if (!query.trim()) return [];
  const q = sql`websearch_to_tsquery('english', ${query})`;
  const conds: SQL[] = [sql`${conversationSummaries.search} @@ ${q}`];
  if (opts.from) conds.push(gte(conversationSummaries.createdAt, opts.from));
  if (opts.to) conds.push(lt(conversationSummaries.createdAt, opts.to));
  return db
    .select({
      id: conversationSummaries.id,
      kind: conversationSummaries.kind,
      day: conversationSummaries.day,
      fromMessageId: conversationSummaries.fromMessageId,
      toMessageId: conversationSummaries.toMessageId,
      createdAt: conversationSummaries.createdAt,
      snippet: sql<string>`ts_headline('english', ${conversationSummaries.content}, ${q}, 'MaxWords=40, MinWords=15, StartSel=«, StopSel=»')`,
    })
    .from(conversationSummaries)
    .where(and(...conds))
    .orderBy(desc(sql`ts_rank(${conversationSummaries.search}, ${q})`), desc(conversationSummaries.createdAt))
    .limit(opts.limit ?? 4);
}
