import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DB,
  addLearningItem,
  countDueRecallCards,
  createTrack,
  dueRecallCards,
  getRecallCard,
  learningItems,
  recallCards,
  recallStatus,
  reviewRecallCard,
  suspendRecallCard,
  syncRecallCards,
  updateLearningItem,
  updateProfile,
  upsertRecallCard,
} from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";
import { eq } from "drizzle-orm";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T05:00:00Z");
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

describe("recall cards from takeaways", () => {
  it("creates one card when a takeaway is saved and updates its answer when the takeaway changes", async () => {
    const track = await createTrack(db, { title: "Rust", milestones: ["Ownership"] });
    const { item } = await addLearningItem(db, { title: "The Rust Book ch. 4", trackId: track.id }, NOW);
    await updateLearningItem(db, item.id, { status: "done" }, NOW);
    expect(await db.select().from(recallCards)).toHaveLength(0); // no takeaway, no card

    await updateLearningItem(db, item.id, { takeaway: "Each value has exactly one owner" }, NOW);
    const [card] = await db.select().from(recallCards).where(eq(recallCards.learningItemId, item.id));
    expect(card!.prompt).toBe("What was your main takeaway from “The Rust Book ch. 4”?");
    expect(card!.answer).toBe("Each value has exactly one owner");
    expect(card!.dueAt).toEqual(days(1)); // first recall tomorrow
    expect(card!.lastReviewAt).toBeNull();

    await updateLearningItem(db, item.id, { takeaway: "One owner; borrowing lends access without moving it" }, NOW);
    const all = await db.select().from(recallCards).where(eq(recallCards.learningItemId, item.id));
    expect(all).toHaveLength(1);
    expect(all[0]!.answer).toBe("One owner; borrowing lends access without moving it");
    expect(all[0]!.id).toBe(card!.id);
  });

  it("lets another feature supply a better question, kept across takeaway edits", async () => {
    const { item } = await addLearningItem(db, { title: "Lifetimes talk" }, NOW);
    await updateLearningItem(db, item.id, { status: "done", takeaway: "Lifetimes describe, they don't extend" }, NOW);
    await upsertRecallCard(db, item.id, { prompt: "Do lifetime annotations change how long a value lives?" }, NOW);
    await updateLearningItem(db, item.id, { takeaway: "Annotations only describe relationships" }, NOW);
    const [card] = await db.select().from(recallCards).where(eq(recallCards.learningItemId, item.id));
    expect(card!.prompt).toBe("Do lifetime annotations change how long a value lives?");
    expect(card!.answer).toBe("Annotations only describe relationships");
  });

  it("backfills cards for takeaways saved before recall existed", async () => {
    const { item } = await addLearningItem(db, { title: "Old article" }, NOW);
    await db.update(learningItems).set({ takeaway: "Written straight to the table" }).where(eq(learningItems.id, item.id));
    expect(await syncRecallCards(db, NOW)).toBe(1);
    expect(await syncRecallCards(db, NOW)).toBe(0);
  });
});

describe("FSRS scheduling", () => {
  it("advances intervals on Good, lapses on Again, and stores real dates", async () => {
    const { item } = await addLearningItem(db, { title: "Async in depth" }, NOW);
    await updateLearningItem(db, item.id, { status: "done", takeaway: "Futures do nothing until polled" }, NOW);
    const card = (await db.select().from(recallCards).where(eq(recallCards.learningItemId, item.id)))[0]!;

    expect((await dueRecallCards(db, NOW)).map((c) => c.id)).not.toContain(card.id);
    expect((await dueRecallCards(db, days(1))).map((c) => c.id)).toContain(card.id);

    const first = await reviewRecallCard(db, card.id.slice(0, 8), "good", days(1));
    expect(first.intervalDays).toBeGreaterThan(1);
    expect(first.card.lastReviewAt).toEqual(days(1));
    expect(first.card.lastRating).toBe(3);

    const second = await reviewRecallCard(db, card.id, "good", first.card.dueAt);
    expect(second.intervalDays).toBeGreaterThan(first.intervalDays);

    const reloaded = await getRecallCard(db, card.id);
    expect(reloaded.dueAt).toBeInstanceOf(Date);
    expect(reloaded.fsrs.reps).toBe(2);

    const lapse = await reviewRecallCard(db, card.id, "again", reloaded.dueAt);
    expect(lapse.lapsed).toBe(true);
    expect(lapse.intervalDays).toBeLessThan(1);
    expect(lapse.card.fsrs.lapses).toBe(1);
  });

  it("suspends cards and reports per-track retention and the weakest topics", async () => {
    const at = days(400);
    const status = await recallStatus(db, at);
    expect(status.total).toBeGreaterThanOrEqual(4);
    const rust = status.tracks.find((t) => t.trackTitle === "Rust")!;
    expect(rust.cards).toBe(1);
    expect(rust.retention).toBeNull(); // never reviewed
    expect(status.retention).toBeGreaterThan(0);
    expect(status.retention).toBeLessThan(1);
    expect(status.weakest[0]!.itemTitle).toBe("Async in depth");

    const before = await countDueRecallCards(db, at);
    const [first] = await dueRecallCards(db, at, 1);
    await suspendRecallCard(db, first!.id, true, at);
    expect(await countDueRecallCards(db, at)).toBe(before - 1);
    expect((await recallStatus(db, at)).suspended).toBe(1);
  });
});

describe("recall + learning sessions", () => {
  it("uses the session's check question as the card's question", async () => {
    const { db: d, close: c } = await (await import("../src/testing.ts")).createTestDb();
    try {
      const { addLearningItem, updateLearningItem } = await import("../src/services/learning.ts");
      const { recallCards } = await import("../src/db/schema.ts");
      const now = new Date("2026-12-16T10:00:00Z");
      const { item } = await addLearningItem(d, { title: "Rust ownership talk", type: "video" }, now);
      await updateLearningItem(d, item.id, { status: "done", takeaway: "Each value has one owner; borrowing lends access.", recallQuestion: "Who owns a value in Rust, and what does borrowing do?" }, now);
      const [card] = await d.select().from(recallCards);
      expect(card?.prompt).toBe("Who owns a value in Rust, and what does borrowing do?");
      expect(card?.answer).toMatch(/one owner/);
    } finally {
      await c();
    }
  });
});
