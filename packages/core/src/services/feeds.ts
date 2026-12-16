/** Discovery sources (RSS/Atom feeds) and their items. */
import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { feedItems, feeds, learningItems } from "../db/schema.ts";
import { resolveId } from "./ids.ts";
import { normalizeUrl, resolveTrackId } from "./learning.ts";

export type Feed = typeof feeds.$inferSelect;
export type FeedItem = typeof feedItems.$inferSelect;

export const MAX_FEEDS = 30;

export async function addFeed(db: DB, input: { url: string; title?: string; trackId?: string | null }): Promise<Feed> {
  const url = new URL(input.url).toString();
  const count = (await db.select({ id: feeds.id }).from(feeds)).length;
  if (count >= MAX_FEEDS) throw new Error(`At most ${MAX_FEEDS} sources: a digest should stay small.`);
  const [row] = await db
    .insert(feeds)
    .values({ url, title: (input.title ?? new URL(url).hostname).slice(0, 120), trackId: input.trackId ? await resolveTrackId(db, input.trackId) : null })
    .onConflictDoUpdate({ target: feeds.url, set: { enabled: true } })
    .returning();
  return row!;
}

export async function listFeeds(db: DB): Promise<Feed[]> {
  return db.select().from(feeds).orderBy(asc(feeds.createdAt));
}

export async function removeFeed(db: DB, idOrPrefix: string): Promise<void> {
  await db.delete(feeds).where(eq(feeds.id, await resolveId(db, feeds, feeds.id, idOrPrefix)));
}

export async function recordFeedFetch(db: DB, id: string, at: Date, error: string | null, title?: string): Promise<void> {
  await db
    .update(feeds)
    .set({ lastFetchedAt: at, lastError: error?.slice(0, 300) ?? null, ...(title && { title: title.slice(0, 120) }) })
    .where(eq(feeds.id, id));
}

export async function upsertFeedItems(
  db: DB,
  feedId: string,
  items: Array<{ url: string; title: string; summary?: string | null; publishedAt?: Date | null }>,
  now: Date,
): Promise<number> {
  let added = 0;
  for (const it of items.slice(0, 50)) {
    let url: string;
    try {
      url = normalizeUrl(it.url);
    } catch {
      continue;
    }
    const rows = await db
      .insert(feedItems)
      .values({ feedId, url, title: it.title.slice(0, 300), summary: it.summary?.slice(0, 600) ?? null, publishedAt: it.publishedAt ?? null, createdAt: now })
      .onConflictDoNothing()
      .returning({ id: feedItems.id });
    added += rows.length;
  }
  return added;
}

/** Unjudged items from the last `days`, minus anything already in the learning queue. */
export async function digestCandidates(db: DB, now: Date, days = 7, limit = 60) {
  const rows = await db
    .select({ item: feedItems, feed: feeds })
    .from(feedItems)
    .innerJoin(feeds, eq(feeds.id, feedItems.feedId))
    .where(and(eq(feedItems.status, "new"), gte(feedItems.createdAt, new Date(now.getTime() - days * 86_400_000))))
    .orderBy(desc(feedItems.publishedAt))
    .limit(limit * 2);
  const saved = new Set(
    (await db.select({ url: learningItems.url }).from(learningItems).where(inArray(learningItems.url, rows.map((r) => r.item.url).length ? rows.map((r) => r.item.url) : ["-"]))).map((r) => r.url),
  );
  // Items the user already saved another way are settled: mark them so they're never re-judged.
  const already = rows.filter((r) => saved.has(r.item.url)).map((r) => r.item.id);
  if (already.length) await db.update(feedItems).set({ status: "passed" }).where(inArray(feedItems.id, already));
  return rows.filter((r) => !saved.has(r.item.url)).slice(0, limit);
}

export async function markFeedItems(db: DB, ids: string[], status: FeedItem["status"]): Promise<void> {
  if (ids.length) await db.update(feedItems).set({ status }).where(inArray(feedItems.id, ids));
}
