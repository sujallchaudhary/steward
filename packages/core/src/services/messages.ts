import { and, asc, count, desc, eq, gt, lte, max, min, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { chatSessions, messages } from "../db/schema.ts";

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

/** The replay window (see `replayStart`) within the current chat session, oldest first. */
export async function historyWindow(db: DB, keep = 20): Promise<StoredMessage[]> {
  const after = await currentSessionStart(db);
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(messages).where(gt(messages.id, after));
  const start = replayStart(row?.n ?? 0, keep);
  return db.select().from(messages).where(gt(messages.id, after)).orderBy(asc(messages.id)).offset(start).limit(2 * keep);
}

/** Id of the first message in the replay window (undefined when the session is empty). */
export async function historyWindowStartId(db: DB, keep = 20): Promise<number | undefined> {
  const after = await currentSessionStart(db);
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(messages).where(gt(messages.id, after));
  const [first] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(gt(messages.id, after))
    .orderBy(asc(messages.id))
    .offset(replayStart(row?.n ?? 0, keep))
    .limit(1);
  return first?.id;
}

// ---------- Chat sessions ("New chat") ----------

export type ChatSessionRow = typeof chatSessions.$inferSelect;

/** Messages with id > this belong to the current session (0 = the whole log). */
export async function currentSessionStart(db: DB): Promise<number> {
  const [row] = await db.select({ after: chatSessions.afterMessageId }).from(chatSessions).orderBy(desc(chatSessions.id)).limit(1);
  return row?.after ?? 0;
}

/**
 * Start a new chat: later turns replay only what comes after this point. Starting one when the
 * current session has no messages yet does nothing (no empty sessions pile up).
 */
export async function startChatSession(db: DB, now: Date, via = "dashboard"): Promise<{ started: boolean; afterMessageId: number }> {
  const [after, last] = await Promise.all([currentSessionStart(db), lastMessageId(db)]);
  if (last <= after) return { started: false, afterMessageId: after };
  await db.insert(chatSessions).values({ afterMessageId: last, startedVia: via, startedAt: now });
  return { started: true, afterMessageId: last };
}

export interface ChatSessionSummary {
  /** 0 = the conversation before the first "New chat". */
  id: number;
  afterMessageId: number;
  /** Last message id of the session (inclusive); null for the current one. */
  untilMessageId: number | null;
  current: boolean;
  /** The first thing the user said (trimmed), or null when only Steward spoke. */
  title: string | null;
  messages: number;
  startedAt: Date | null;
  lastAt: Date | null;
}

const titleOf = (text: string) => {
  const t = text.replace(/^\[(?:\d+ photos|photo)\]\s*/, "").replace(/\n\[photo: [^\]]*\]/g, "").replace(/\s+/g, " ").trim();
  return t ? (t.length > 60 ? `${t.slice(0, 59)}…` : t) : "Photo";
};

/** Every session, newest first, with a title (the user's first message) and counts. */
export async function listChatSessions(db: DB, limit = 50): Promise<ChatSessionSummary[]> {
  const rows = await db.select().from(chatSessions).orderBy(asc(chatSessions.id));
  const ranges: Array<{ id: number; after: number; until: number | null; startedAt: Date | null }> = [];
  if (!rows.length || rows[0]!.afterMessageId > 0) ranges.push({ id: 0, after: 0, until: rows[0]?.afterMessageId ?? null, startedAt: null });
  rows.forEach((r, i) => ranges.push({ id: r.id, after: r.afterMessageId, until: rows[i + 1]?.afterMessageId ?? null, startedAt: r.startedAt }));
  const out: ChatSessionSummary[] = [];
  for (const r of ranges.reverse().slice(0, limit)) {
    const where = and(gt(messages.id, r.after), r.until === null ? undefined : lte(messages.id, r.until));
    const [stats] = await db.select({ n: count(), first: min(messages.createdAt), last: max(messages.createdAt) }).from(messages).where(where);
    const [firstUser] = await db
      .select({ content: messages.content })
      .from(messages)
      .where(and(where, eq(messages.role, "user")))
      .orderBy(asc(messages.id))
      .limit(1);
    const n = Number(stats?.n ?? 0);
    if (n === 0 && r.until !== null) continue; // an empty past session (shouldn't happen)
    out.push({
      id: r.id,
      afterMessageId: r.after,
      untilMessageId: r.until,
      current: r.until === null,
      title: firstUser ? titleOf(firstUser.content) : null,
      messages: n,
      startedAt: r.startedAt ?? (stats?.first ? new Date(stats.first) : null),
      lastAt: stats?.last ? new Date(stats.last) : null,
    });
  }
  return out;
}

/** The last `limit` messages of a session (default: the current one), oldest first. */
export async function sessionMessages(db: DB, sessionId: number | null, limit = 200): Promise<StoredMessage[]> {
  let after: number;
  let until: number | null = null;
  if (sessionId === null) after = await currentSessionStart(db);
  else if (sessionId === 0) {
    after = 0;
    const [first] = await db.select().from(chatSessions).orderBy(asc(chatSessions.id)).limit(1);
    until = first?.afterMessageId ?? null;
  } else {
    const rows = await db.select().from(chatSessions).orderBy(asc(chatSessions.id));
    const i = rows.findIndex((r) => r.id === sessionId);
    if (i < 0) return [];
    after = rows[i]!.afterMessageId;
    until = rows[i + 1]?.afterMessageId ?? null;
  }
  const where = and(gt(messages.id, after), until === null ? undefined : lte(messages.id, until));
  const rows = await db.select().from(messages).where(where).orderBy(desc(messages.id)).limit(limit);
  return rows.reverse();
}

/** Id of the newest message (0 when the log is empty). */
export async function lastMessageId(db: DB): Promise<number> {
  const [row] = await db.select({ id: messages.id }).from(messages).orderBy(desc(messages.id)).limit(1);
  return row?.id ?? 0;
}
