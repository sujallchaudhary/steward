import { desc } from "drizzle-orm";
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
