/** RSS 2.0 / Atom (incl. YouTube channel feeds) parsing and syncing, via the SSRF-safe fetcher. */
import { type DB, listFeeds, recordFeedFetch, upsertFeedItems } from "@steward/core";
import { DOMParser } from "linkedom";
import { safeFetch } from "./web.ts";

export interface ParsedFeed {
  title: string | null;
  items: Array<{ url: string; title: string; summary: string | null; publishedAt: Date | null }>;
}

/** The handful of DOM methods we use (the server build has no DOM lib types). */
interface El {
  textContent: string | null;
  querySelector(sel: string): El | null;
  querySelectorAll(sel: string): Iterable<El>;
  getAttribute(name: string): string | null;
  getElementsByTagName(name: string): ArrayLike<El>;
}

const text = (el: El | null | undefined) => el?.textContent?.replace(/\s+/g, " ").trim() || null;
const strip = (html: string | null) => (html ? html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 600) : null);
const date = (s: string | null) => {
  const d = s ? new Date(s) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

export function parseFeed(xml: string): ParsedFeed {
  const doc = new DOMParser().parseFromString(xml, "text/xml") as unknown as El;
  const rssItems = [...doc.querySelectorAll("item")];
  if (rssItems.length) {
    return {
      title: text(doc.querySelector("channel > title")),
      items: rssItems.flatMap((i) => {
        const url = text(i.querySelector("link")) ?? text(i.querySelector("guid"));
        const title = text(i.querySelector("title"));
        return url && title && /^https?:\/\//.test(url)
          ? [{ url, title, summary: strip(text(i.querySelector("description"))), publishedAt: date(text(i.querySelector("pubDate"))) }]
          : [];
      }),
    };
  }
  const entries = [...doc.querySelectorAll("entry")];
  return {
    title: text(doc.querySelector("feed > title")),
    items: entries.flatMap((e) => {
      const link = [...e.querySelectorAll("link")].find((l) => !l.getAttribute("rel") || l.getAttribute("rel") === "alternate");
      const url = link?.getAttribute("href") ?? null;
      const title = text(e.querySelector("title"));
      const summary = text(e.querySelector("summary")) ?? text(e.querySelector("content")) ?? text(e.getElementsByTagName("media:description")[0]);
      return url && title && /^https?:\/\//.test(url)
        ? [{ url, title, summary: strip(summary), publishedAt: date(text(e.querySelector("published")) ?? text(e.querySelector("updated"))) }]
        : [];
    }),
  };
}

/** Fetch every enabled feed; failures are recorded per feed and never stop the others. */
export async function syncFeeds(db: DB, now = new Date()): Promise<{ feeds: number; added: number; failed: number }> {
  let added = 0;
  let failed = 0;
  const all = (await listFeeds(db)).filter((f) => f.enabled);
  for (const f of all) {
    try {
      const res = await safeFetch(f.url, { accept: /(xml|rss|atom)/i });
      if (!res.body) throw new Error(`not a feed (${res.contentType || "unknown type"})`);
      const parsed = parseFeed(res.body);
      if (!parsed.items.length) throw new Error("no items found (is this an RSS/Atom URL?)");
      added += await upsertFeedItems(db, f.id, parsed.items, now);
      await recordFeedFetch(db, f.id, now, null, f.title === new URL(f.url).hostname ? parsed.title ?? undefined : undefined);
    } catch (err) {
      failed++;
      await recordFeedFetch(db, f.id, now, (err as Error).message);
    }
  }
  return { feeds: all.length, added, failed };
}
