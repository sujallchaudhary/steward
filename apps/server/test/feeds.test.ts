import type { ClaudeClient } from "@steward/brain";
import { weeklyDigest } from "@steward/brain";
import { type DB, addFeed, addLearningItem, createTrack, digestCandidates, feedItems, updateProfile, upsertFeedItems } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseFeed, syncFeeds } from "../src/integrations/feeds.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-19T04:30:00Z");
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>Rust Blog</title>
<item><title>Announcing Rust 1.95</title><link>https://blog.rust-lang.org/2026/12/11/Rust-1.95.html</link><pubDate>Thu, 11 Dec 2026 00:00:00 +0000</pubDate><description>&lt;p&gt;New &lt;b&gt;features&lt;/b&gt;&lt;/p&gt;</description></item>
<item><title>No link</title></item></channel></rss>`;
const ATOM_YT = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/"><title>Jon Gjengset</title>
<entry><title>Crust of Rust: Traits</title><link rel="alternate" href="https://www.youtube.com/watch?v=abc123xyz00"/><published>2026-12-15T10:00:00+00:00</published>
<media:group><media:description>Deep dive into trait objects</media:description></media:group></entry></feed>`;

describe("feed parsing", () => {
  it("reads RSS 2.0 (stripping HTML) and skips items without links", () => {
    const f = parseFeed(RSS);
    expect(f.title).toBe("Rust Blog");
    expect(f.items).toEqual([
      { url: "https://blog.rust-lang.org/2026/12/11/Rust-1.95.html", title: "Announcing Rust 1.95", summary: "New features", publishedAt: new Date("2026-12-11T00:00:00Z") },
    ]);
  });
  it("reads Atom incl. YouTube channel feeds", () => {
    const f = parseFeed(ATOM_YT);
    expect(f.items[0]).toMatchObject({ url: "https://www.youtube.com/watch?v=abc123xyz00", title: "Crust of Rust: Traits", summary: "Deep dive into trait objects" });
  });
  it("records an error for feeds on private addresses instead of fetching them", async () => {
    await addFeed(db, { url: "http://127.0.0.1/feed.xml" });
    const r = await syncFeeds(db, NOW);
    expect(r.failed).toBe(1);
  });
});

describe("weekly digest", () => {
  it("picks only real candidates, caps serendipity at one, saves suggestions, and skips what's already saved", async () => {
    const track = await createTrack(db, { title: "Rust", milestones: ["Traits"] });
    const feed = await addFeed(db, { url: "https://blog.rust-lang.org/feed.xml", title: "Rust Blog", trackId: track.id });
    await upsertFeedItems(
      db,
      feed.id,
      [
        { url: "https://blog.rust-lang.org/a", title: "Traits in depth" },
        { url: "https://blog.rust-lang.org/b", title: "Release notes" },
        { url: "https://example.com/c", title: "How sleep affects memory" },
        { url: "https://example.com/d", title: "Already saved" },
        { url: "https://example.com/e", title: "Another curiosity" },
      ],
      NOW,
    );
    await addLearningItem(db, { url: "https://example.com/d", title: "Already saved" }, NOW);
    const candidates = await digestCandidates(db, NOW);
    expect(candidates.map((c) => c.item.title)).not.toContain("Already saved");

    const client = {
      beta: {
        messages: {
          parse: async () => ({
            model: "claude-haiku-5-5",
            stop_reason: "end_turn",
            usage: { input_tokens: 500, output_tokens: 80 },
            parsed_output: {
              picks: [
                { n: 0, why: "Your next milestone is traits", type: "article", serendipity: false },
                { n: 0, why: "dup", type: "article", serendipity: false },
                { n: 99, why: "invented", type: "article", serendipity: false },
                { n: 2, why: "Sleep and learning", type: "article", serendipity: true },
                { n: 3, why: "second serendipity", type: "article", serendipity: true },
              ],
            },
          }),
        },
      },
    } as unknown as ClaudeClient;
    const r = await weeklyDigest({ db, client }, NOW);
    expect(r.items.map((i) => [i.title, i.status, i.trackId === track.id])).toEqual([
      ["Traits in depth", "suggested", true],
      ["How sleep affects memory", "suggested", false],
    ]);
    expect(r.items[1]?.reason).toMatch(/^✨/);
    const statuses = (await db.select().from(feedItems)).map((i) => i.status);
    expect(statuses.filter((s) => s === "new")).toHaveLength(0); // everything judged once
  });
});
