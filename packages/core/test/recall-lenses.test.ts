import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  type DB,
  LEECH_LAPSES,
  addLearningItem,
  createTrack,
  dropRecallCard,
  dueRecallCards,
  getRecallCard,
  leechRecallCards,
  missedCardContext,
  orderDueCards,
  pendingLensItems,
  previewRecallIntervals,
  recallCards,
  recallLeftToday,
  recallReviews,
  recallStatus,
  reviewRecallCard,
  rewriteRecallCard,
  saveLensCards,
  splitRecallCard,
  updateLearningItem,
  updateProfile,
} from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T05:00:00Z"); // 10:30 in Kolkata
const days = (n: number, from = NOW) => new Date(from.getTime() + n * 86_400_000);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(recallCards);
  await updateProfile(db, { timezone: "Asia/Kolkata", settings: { recallDailyCap: 10, recallRetention: 0.9 } });
});

async function itemWithTakeaway(title: string, takeaway: string, at = NOW, trackId?: string) {
  const { item } = await addLearningItem(db, { title, trackId }, at);
  await updateLearningItem(db, item.id, { status: "done", takeaway }, at);
  return item;
}
const cardsOf = (itemId: string) => db.select().from(recallCards).where(eq(recallCards.learningItemId, itemId));

describe("several cards per takeaway", () => {
  it("adds lens cards next to the main card, one per lens, and tracks pending generation", async () => {
    const item = await itemWithTakeaway("Ownership", "Each value has one owner; moving it transfers ownership, borrowing lends access without moving it.");
    expect(await pendingLensItems(db, NOW)).toEqual([item.id]);

    const saved = await saveLensCards(
      db,
      item.id,
      [
        { lens: "cause", prompt: "What happens to ownership when a value is moved?", answer: "Ownership transfers" },
        { lens: "contrast", prompt: "How does borrowing differ from moving?", answer: "Borrowing lends access without moving it" },
        { lens: "contrast", prompt: "Duplicate lens", answer: "ignored" },
        { lens: "main", prompt: "Never overrides the main card", answer: "x" },
      ],
      NOW,
    );
    expect(saved.map((c) => c.lens)).toEqual(["cause", "contrast"]);
    const all = await cardsOf(item.id);
    expect(all.map((c) => c.lens).sort()).toEqual(["cause", "contrast", "main"]);
    expect(all.every((c) => c.dueAt.getTime() === days(1).getTime())).toBe(true);
    expect(await pendingLensItems(db, NOW)).toEqual([]); // generation done for this takeaway

    // A changed takeaway: the main card follows it and lens generation is pending again.
    await updateLearningItem(db, item.id, { takeaway: "One owner per value; borrowing lends access." }, days(1));
    expect(await pendingLensItems(db, days(1))).toEqual([item.id]);

    // Regenerating keeps a lens card's schedule, rewords it, and retires lenses no longer produced.
    const contrast = all.find((c) => c.lens === "contrast")!;
    await reviewRecallCard(db, contrast.id, "good", days(1));
    await saveLensCards(db, item.id, [{ lens: "contrast", prompt: "Borrowing vs moving: what does borrowing do?", answer: "Lends access" }], days(1));
    const after = await cardsOf(item.id);
    const c2 = after.find((c) => c.lens === "contrast")!;
    expect(c2.id).toBe(contrast.id);
    expect(c2.prompt).toBe("Borrowing vs moving: what does borrowing do?");
    expect(c2.lastReviewAt).toEqual(days(1));
    expect(after.find((c) => c.lens === "cause")!.droppedAt).toEqual(days(1));
    expect(after.find((c) => c.lens === "main")!.droppedAt).toBeNull();
  });
});

describe("daily cap, ordering and siblings", () => {
  it("orders by lowest recall probability, new cards last, never two of one item back to back", () => {
    const at = (h: number) => new Date(NOW.getTime() + h * 3_600_000);
    const cards = [
      { id: "a1", itemId: "A", retrievability: 0.5, dueAt: at(1) },
      { id: "a2", itemId: "A", retrievability: 0.6, dueAt: at(2) },
      { id: "b1", itemId: "B", retrievability: 0.8, dueAt: at(0) },
      { id: "n1", itemId: "C", retrievability: null, dueAt: at(-5) },
      { id: "n2", itemId: "C", retrievability: null, dueAt: at(-4) },
    ];
    expect(orderDueCards(cards).map((c) => c.id)).toEqual(["a1", "b1", "a2", "n1", "n2"]);
    expect(orderDueCards(cards, "A").map((c) => c.id)).toEqual(["b1", "a1", "n1", "a2", "n2"]);
  });

  it("due lists respect the daily cap (reviews today count against it)", async () => {
    await updateProfile(db, { settings: { recallDailyCap: 3 } });
    for (let i = 0; i < 5; i++) await itemWithTakeaway(`Cap item ${i}`, `Takeaway number ${i} about caps`, new Date(NOW.getTime() + i * 60_000));
    const at = days(2);
    expect(await dueRecallCards(db, at)).toHaveLength(3);
    expect(await dueRecallCards(db, at, 50, { ignoreCap: true })).toHaveLength(5);
    const [first] = await dueRecallCards(db, at);
    await reviewRecallCard(db, first!.id, "again", at);
    await reviewRecallCard(db, first!.id, "good", new Date(at.getTime() + 600_000)); // same card twice: counts once
    expect(await recallLeftToday(db, new Date(at.getTime() + 700_000))).toBe(2);
    expect(await dueRecallCards(db, new Date(at.getTime() + 700_000))).toHaveLength(2);
    // Next local day: the cap resets.
    expect(await recallLeftToday(db, days(1, at))).toBe(3);
  });

  it("puts the weakest reviewed card first", async () => {
    const strong = await itemWithTakeaway("Strong", "Tests catch regressions early");
    const weak = await itemWithTakeaway("Weak", "Indexes speed up reads but slow writes");
    const [s] = await cardsOf(strong.id);
    const [w] = await cardsOf(weak.id);
    await reviewRecallCard(db, s!.id, "easy", days(1));
    await reviewRecallCard(db, w!.id, "hard", days(1));
    const due = await dueRecallCards(db, days(200), 50, { ignoreCap: true });
    expect(due.map((d) => d.id)).toEqual([w!.id, s!.id]);
    expect(due[0]!.retrievability!).toBeLessThan(due[1]!.retrievability!);
  });
});

describe("desired retention", () => {
  it("a higher target retention gives shorter intervals", async () => {
    const a = await itemWithTakeaway("Retention A", "Spacing beats cramming");
    const b = await itemWithTakeaway("Retention B", "Spacing beats cramming");
    const [ca] = await cardsOf(a.id);
    const [cb] = await cardsOf(b.id);
    const low = await previewRecallIntervals(ca!, days(1), 0.8);
    const high = await previewRecallIntervals(ca!, days(1), 0.97);
    expect(high.good).toBeLessThan(low.good);

    await updateProfile(db, { settings: { recallRetention: 0.97 } });
    const r97 = await reviewRecallCard(db, ca!.id, "good", days(1));
    await updateProfile(db, { settings: { recallRetention: 0.8 } });
    const r80 = await reviewRecallCard(db, cb!.id, "good", days(1));
    expect(r97.intervalDays).toBeLessThan(r80.intervalDays);
  });
});

describe("leeches", () => {
  async function lapseUntilLeech(cardId: string) {
    let at = days(1);
    let r = await reviewRecallCard(db, cardId, "good", at);
    for (let i = 0; i < 40 && !r.leech; i++) {
      at = r.card.dueAt;
      r = await reviewRecallCard(db, cardId, r.card.fsrs.state === 2 ? "again" : "good", at); // 2 = Review: lapse it
    }
    return r;
  }

  it(`suspends a card after ${LEECH_LAPSES} lapses and offers rewrite / split / drop`, async () => {
    const item = await itemWithTakeaway("Leechy", "Caches trade memory for speed; invalidation is the hard part");
    const [card] = await cardsOf(item.id);
    const r = await lapseUntilLeech(card!.id);
    expect(r.leech).toBe(true);
    expect(r.card.fsrs.lapses).toBe(LEECH_LAPSES);
    expect(r.card.suspendedAt).not.toBeNull();
    expect(r.card.leechAt).not.toBeNull();
    expect((await leechRecallCards(db)).map((l) => l.id)).toEqual([card!.id]);
    expect(await dueRecallCards(db, days(400), 50, { ignoreCap: true })).toHaveLength(0);
    expect((await recallStatus(db, days(400))).leeches).toBe(1);

    // Rewrite: fresh schedule, active again tomorrow, no longer a leech.
    const at = days(100);
    const re = await rewriteRecallCard(db, card!.id, { prompt: "What is the hard part of caching?" }, at);
    expect(re).toMatchObject({ prompt: "What is the hard part of caching?", suspendedAt: null, leechAt: null, lastReviewAt: null });
    expect(re.fsrs.lapses).toBe(0);
    expect(re.dueAt).toEqual(days(1, at));
    expect(await leechRecallCards(db)).toHaveLength(0);
  });

  it("split replaces the card with smaller ones; drop retires it for good", async () => {
    const item = await itemWithTakeaway("Splitty", "Caches trade memory for speed; invalidation is the hard part");
    const [card] = await cardsOf(item.id);
    const made = await splitRecallCard(
      db,
      card!.id,
      [
        { prompt: "What do caches trade for speed?", answer: "Memory" },
        { prompt: "What is the hard part of caching?", answer: "Invalidation" },
      ],
      NOW,
    );
    expect(made).toHaveLength(2);
    expect(new Set(made.map((m) => m.lens)).size).toBe(2);
    expect((await getRecallCard(db, card!.id)).droppedAt).toEqual(NOW);
    await expect(splitRecallCard(db, made[0]!.id, [{ prompt: "only one", answer: "x" }], NOW)).rejects.toThrow(/at least 2/);

    const dropped = await dropRecallCard(db, made[0]!.id, NOW);
    expect(dropped.droppedAt).toEqual(NOW);
    expect(dropped.suspendedAt).toEqual(NOW);
  });
});

describe("progress without streaks", () => {
  it("per track: knowledge retained, true retention over 30 days, cards due", async () => {
    await db.delete(recallReviews);
    const track = await createTrack(db, { title: "Databases" });
    const i1 = await itemWithTakeaway("Indexes", "Indexes speed reads", NOW, track.id);
    const i2 = await itemWithTakeaway("WAL", "The log is written before the data", NOW, track.id);
    const [c1] = await cardsOf(i1.id);
    const [c2] = await cardsOf(i2.id);
    await reviewRecallCard(db, c1!.id, "good", days(1));
    await reviewRecallCard(db, c2!.id, "again", days(1));
    const r2 = await reviewRecallCard(db, c2!.id, "good", days(1.01));
    await reviewRecallCard(db, c1!.id, "easy", days(5));

    const at = days(6);
    const s = await recallStatus(db, at);
    const t = s.tracks.find((x) => x.trackId === track.id)!;
    expect(t.reviews30).toBe(4);
    expect(t.trueRetention).toBeCloseTo(3 / 4);
    expect(t.cards).toBe(2);
    expect(t.retained).toBeGreaterThan(1);
    expect(t.retained).toBeLessThanOrEqual(2);
    expect(t.due).toBe(r2.card.dueAt <= at ? 1 : 0);
    // Reviews older than 30 days fall out of true retention.
    expect((await recallStatus(db, days(40))).tracks.find((x) => x.trackId === track.id)!.trueRetention).toBeNull();
    expect(s.dailyCap).toBe(10);
    expect(s.desiredRetention).toBe(0.9);
  });

  it("after a miss: the takeaway with its source item, no related note without semantic memory", async () => {
    const { item } = await addLearningItem(db, { title: "Rust book", url: "https://doc.rust-lang.org/book/ch04" }, NOW);
    await updateLearningItem(db, item.id, { status: "done", takeaway: "Borrowing lends access" }, NOW);
    const [card] = await cardsOf(item.id);
    const m = await missedCardContext(db, card!.id);
    expect(m).toMatchObject({ itemTitle: "Rust book", takeaway: "Borrowing lends access", related: null });
    expect(m.url).toContain("doc.rust-lang.org");
    expect((await missedCardContext(db, card!.id, "some-model")).related).toBeNull(); // not indexed yet
  });
});
