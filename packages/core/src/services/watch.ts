/**
 * The watch list: the user's standing instructions for the reflective heartbeat ("nudge me if I
 * haven't exercised by 6pm", "call mom this week"). Added in chat only with a verbatim quote from
 * the user's own message (same guardrail as memory writes), or from the dashboard. Never deleted:
 * removing one archives it.
 */
import { and, desc, eq, isNull } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { watchItems } from "../db/schema.ts";
import { containsSecret } from "./guardrails.ts";
import { resolveId } from "./ids.ts";

export type WatchItem = typeof watchItems.$inferSelect;

/** More than this many active items and the heartbeat digest stops being compact. */
export const MAX_WATCH_ITEMS = 12;

export async function addWatchItem(
  db: DB,
  input: { text: string; quote?: string | null; sourceMessageId?: number | null; source?: "chat" | "dashboard" },
  now: Date,
): Promise<WatchItem> {
  const text = input.text.trim().replace(/\s+/g, " ");
  if (text.length < 3) throw new Error("A watch item needs a few words saying what to keep an eye on.");
  if (text.length > 300) throw new Error("Keep a watch item under 300 characters.");
  if (containsSecret(text)) throw new Error("That looks like a password or key; it can't go on the watch list.");
  const active = await activeWatchItems(db);
  const same = active.find((w) => w.text.toLowerCase() === text.toLowerCase());
  if (same) return same;
  if (active.length >= MAX_WATCH_ITEMS) throw new Error(`The watch list is full (${MAX_WATCH_ITEMS}). Archive one first.`);
  const [row] = await db
    .insert(watchItems)
    .values({ text, quote: input.quote ?? null, sourceMessageId: input.sourceMessageId ?? null, source: input.source ?? "chat", createdAt: now })
    .returning();
  return row!;
}

/** Active items, oldest first. */
export async function activeWatchItems(db: DB): Promise<WatchItem[]> {
  return db.select().from(watchItems).where(eq(watchItems.active, true)).orderBy(watchItems.createdAt);
}

/** Active items first, then the most recently archived. */
export async function listWatchItems(db: DB, opts: { includeArchived?: boolean; limit?: number } = {}): Promise<WatchItem[]> {
  const active = await activeWatchItems(db);
  if (!opts.includeArchived) return active;
  const archived = await db
    .select()
    .from(watchItems)
    .where(eq(watchItems.active, false))
    .orderBy(desc(watchItems.archivedAt))
    .limit(opts.limit ?? 20);
  return [...active, ...archived];
}

/** Archive (never delete). Archiving an already archived item is a no-op. */
export async function archiveWatchItem(db: DB, idOrPrefix: string, now: Date): Promise<WatchItem> {
  const id = await resolveId(db, watchItems, watchItems.id, idOrPrefix);
  const [row] = await db
    .update(watchItems)
    .set({ active: false, archivedAt: now })
    .where(and(eq(watchItems.id, id), isNull(watchItems.archivedAt)))
    .returning();
  if (row) return row;
  const [existing] = await db.select().from(watchItems).where(eq(watchItems.id, id));
  return existing!;
}
