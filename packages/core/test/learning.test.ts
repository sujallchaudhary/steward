import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DB,
  addLearningItem,
  buildDayContext,
  createTrack,
  detectMatters,
  freeOptions,
  learningOverview,
  listLearningItems,
  listTracks,
  normalizeUrl,
  updateLearningItem,
  updateProfile,
  updateTrack,
  youtubeId,
} from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T05:00:00Z");
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

describe("urls", () => {
  it("normalises tracking params and YouTube forms for de-duplication", () => {
    expect(normalizeUrl("https://Example.com/post?utm_source=x&id=3#comments")).toBe("https://example.com/post?id=3");
    expect(youtubeId("https://youtu.be/dQw4w9WgXcQ?si=abc")).toBe("dQw4w9WgXcQ");
    expect(normalizeUrl("https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=30s")).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(normalizeUrl("https://www.youtube.com/shorts/dQw4w9WgXcQ")).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  });
});

describe("tracks and the WIP-limited queue", () => {
  it("caps active tracks at 3", async () => {
    await createTrack(db, { title: "Rust", milestones: ["Ownership", "Traits", "Async"] });
    await createTrack(db, { title: "Statistics" });
    await createTrack(db, { title: "Writing" });
    await expect(createTrack(db, { title: "Piano" })).rejects.toThrow(/already have 3 active tracks/);
  });

  it("queues up to 5 per track, then backlogs, and promotes on finish", async () => {
    const [rust] = await listTracks(db);
    const placements: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const r = await addLearningItem(db, { url: `https://example.com/rust-${i}`, title: `Rust ${i}`, type: "article", trackId: rust!.id }, NOW);
      placements.push(r.placement);
    }
    expect(placements).toEqual(["queued", "queued", "queued", "queued", "queued", "backlog"]);
    const dup = await addLearningItem(db, { url: "https://example.com/rust-1?utm_campaign=z", title: "x", trackId: rust!.id }, NOW);
    expect(dup.duplicate).toBe(true);

    const first = (await listLearningItems(db, { trackId: rust!.id }))[0]!;
    await updateLearningItem(db, first.id, { status: "in_progress" }, NOW);
    await updateLearningItem(db, first.id, { status: "done" }, NOW);
    const queued = await listLearningItems(db, { trackId: rust!.id, statuses: ["queued", "in_progress"] });
    expect(queued.map((q) => q.title)).toContain("Rust 6"); // promoted from the backlog

    const o = await learningOverview(db, NOW);
    expect(o.awaitingTakeaway.map((i) => i.title)).toEqual(["Rust 1"]);
    await updateLearningItem(db, first.id, { takeaway: "Borrowing: one &mut or many &" }, NOW);
    expect((await learningOverview(db, NOW)).awaitingTakeaway).toHaveLength(0);
  });

  it("refuses to push a full queue past its limit", async () => {
    const [rust] = await listTracks(db);
    const r = await addLearningItem(db, { title: "Rust book", type: "book", trackId: rust!.id }, NOW);
    expect(r.placement).toBe("backlog");
    await expect(updateLearningItem(db, r.item.id, { status: "queued" }, NOW)).rejects.toThrow(/queue is full/);
  });

  it("ticks roadmap milestones", async () => {
    const [rust] = await listTracks(db);
    const t = await updateTrack(db, rust!.id, { completeMilestones: [0], addMilestones: ["Build a CLI"] });
    expect(t.roadmap.map((m) => [m.title, m.done])).toEqual([
      ["Ownership", true],
      ["Traits", false],
      ["Async", false],
      ["Build a CLI", false],
    ]);
  });
});

describe("learning in the day", () => {
  it("/free offers the next learning item", async () => {
    const ctx = await buildDayContext(db, NOW);
    const opts = freeOptions(ctx, 30, "medium");
    expect(opts.some((o) => o.kind === "learn")).toBe(true);
  });

  it("flags a track that hasn't moved in a week", async () => {
    const later = new Date(NOW.getTime() + 9 * 86_400_000);
    const ctx = await buildDayContext(db, later);
    const kinds = (await detectMatters(db, ctx)).map((m) => m.type);
    expect(kinds).toContain("learning_stalled");
  });
});
