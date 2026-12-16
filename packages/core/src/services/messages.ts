import { asc, desc, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { messages } from "../db/schema.ts";

export type StoredMessage = typeof messages.$inferSelect;

export async function appendMessage(
  db: DB,
  role: StoredMessage["role"],
  content: string,
  telegramMessageId?: number,
  at = new Date(),
  source: StoredMessage["source"] = "chat",
): Promise<StoredMessage> {
  const [row] = await db.insert(messages).values({ role, content, telegramMessageId, createdAt: at, source }).returning();
  return row!;
}

/** Most recent `limit` messages, oldest first. */
export async function recentMessages(db: DB, limit = 20): Promise<StoredMessage[]> {
  const rows = await db.select().from(messages).orderBy(desc(messages.id)).limit(limit);
  return rows.reverse();
}

/**
 * Where conversation replay starts, as a position (0-based, oldest first) in the whole log.
 * The window holds between `keep + 1` and `2 * keep` messages: the start only moves when the
 * window would exceed `2 * keep`, and then it jumps forward by `keep`. Between jumps the replayed
 * prefix is byte-identical turn after turn, so the prompt cache keeps hitting. The log is
 * append-only, so a position always names the same message.
 */
export function replayStart(total: number, keep = 20): number {
  if (keep <= 0) return total;
  return Math.max(0, Math.floor((total - keep - 1) / keep)) * keep;
}

/** The replay window (see `replayStart`), oldest first. */
export async function historyWindow(db: DB, keep = 20): Promise<StoredMessage[]> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(messages);
  const start = replayStart(row?.n ?? 0, keep);
  return db.select().from(messages).orderBy(asc(messages.id)).offset(start).limit(2 * keep);
}

/** Id of the first message in the replay window (undefined when the log is empty). */
export async function historyWindowStartId(db: DB, keep = 20): Promise<number | undefined> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(messages);
  const [first] = await db
    .select({ id: messages.id })
    .from(messages)
    .orderBy(asc(messages.id))
    .offset(replayStart(row?.n ?? 0, keep))
    .limit(1);
  return first?.id;
}

/** Id of the newest message (0 when the log is empty). */
export async function lastMessageId(db: DB): Promise<number> {
  const [row] = await db.select({ id: messages.id }).from(messages).orderBy(desc(messages.id)).limit(1);
  return row?.id ?? 0;
}
