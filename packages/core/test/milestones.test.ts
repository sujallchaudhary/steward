import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DB,
  addLearningItem,
  completeMilestone,
  createTrack,
  currentMilestoneIndex,
  learningOverview,
  milestoneReadyToClose,
  updateLearningItem,
  updateProfile,
  updateTrack,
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

describe("milestone links", () => {
  it("the current milestone is the first not done", () => {
    expect(currentMilestoneIndex([])).toBeNull();
    expect(currentMilestoneIndex([{ title: "a", done: true }, { title: "b", done: false }])).toBe(1);
    expect(currentMilestoneIndex([{ title: "a", done: true }])).toBeNull();
  });

  it("new items default to the track's current milestone; explicit links and untracked items are respected", async () => {
    const t = await createTrack(db, { title: "Rust", milestones: ["Ownership", "Traits", "Async"] });
    await updateTrack(db, t.id, { completeMilestones: [0] });
    const a = await addLearningItem(db, { title: "Traits chapter", trackId: t.id }, NOW);
    expect(a.item.milestoneIndex).toBe(1);
    const b = await addLearningItem(db, { title: "Ownership recap", trackId: t.id, milestoneIndex: 0 }, NOW);
    expect(b.item.milestoneIndex).toBe(0);
    const c = await addLearningItem(db, { title: "Loose", milestoneIndex: 2 }, NOW);
    expect(c.item.milestoneIndex).toBeNull();
    const s = await addLearningItem(db, { url: "https://example.com/s", title: "Suggested", trackId: t.id, status: "suggested", source: "recommendation" }, NOW);
    expect(s.item.milestoneIndex).toBe(1);

    // Filing into a track (triage) links it to that track's current milestone; leaving a track unlinks.
    const filed = await updateLearningItem(db, c.item.id, { trackId: t.id }, NOW);
    expect(filed.milestoneIndex).toBe(1);
    const moved = await updateLearningItem(db, filed.id, { milestoneIndex: 2 }, NOW);
    expect(moved.milestoneIndex).toBe(2);
    expect((await updateLearningItem(db, moved.id, { status: "queued" }, NOW)).milestoneIndex).toBe(2); // unrelated patch keeps it
    expect((await updateLearningItem(db, moved.id, { trackId: null }, NOW)).milestoneIndex).toBeNull();
  });

  it("follows milestones when the roadmap is replaced", async () => {
    const t = await createTrack(db, { title: "Stats", milestones: ["Distributions", "A/B testing"] });
    const i = await addLearningItem(db, { title: "A/B guide", trackId: t.id, milestoneIndex: 1 }, NOW);
    const d = await addLearningItem(db, { title: "Distributions intro", trackId: t.id, milestoneIndex: 0 }, NOW);
    await updateTrack(db, t.id, { milestones: ["Basics", "A/B testing", "Bayes"] });
    const ov = await learningOverview(db, NOW);
    const stats = ov.tracks.find((x) => x.id === t.id)!;
    expect(stats.milestoneItems).toEqual([{ open: 0, done: 0 }, { open: 1, done: 0 }, { open: 0, done: 0 }]);
    expect((await updateLearningItem(db, i.item.id, {}, NOW)).milestoneIndex).toBe(1);
    expect((await updateLearningItem(db, d.item.id, {}, NOW)).milestoneIndex).toBeNull(); // its milestone is gone
    await updateTrack(db, t.id, { status: "paused" }); // stay under the 3-active-track limit
  });
});

describe("closing milestones", () => {
  it("offers to close a milestone only when its last open item is finished", async () => {
    const t = await createTrack(db, { title: "Writing", milestones: ["Clarity", "Structure"] });
    const a = (await addLearningItem(db, { title: "On Writing Well ch.1", trackId: t.id }, NOW)).item;
    const b = (await addLearningItem(db, { title: "Clarity drills", trackId: t.id }, NOW)).item;
    const later = (await addLearningItem(db, { title: "Structure essay", trackId: t.id, milestoneIndex: 1 }, NOW)).item;

    await updateLearningItem(db, a.id, { status: "done" }, NOW);
    expect(await milestoneReadyToClose(db, a.id)).toBeNull(); // b is still queued for "Clarity"
    expect(await milestoneReadyToClose(db, later.id)).toBeNull(); // not finished

    await updateLearningItem(db, b.id, { status: "in_progress" }, NOW);
    await updateLearningItem(db, b.id, { status: "done" }, NOW);
    expect(await milestoneReadyToClose(db, b.id.slice(0, 8))).toEqual({ trackId: t.id, trackTitle: "Writing", index: 0, title: "Clarity" });

    const r = await completeMilestone(db, t.id, 0);
    expect(r.completed).toEqual({ index: 0, title: "Clarity" });
    expect(r.next).toEqual({ index: 1, title: "Structure", queued: 1 });
    expect(await milestoneReadyToClose(db, b.id)).toBeNull(); // already done

    const ov = (await learningOverview(db, NOW)).tracks.find((x) => x.id === t.id)!;
    expect(ov.currentMilestone).toBe(1);
    expect(ov.milestoneItems).toEqual([{ open: 0, done: 2 }, { open: 1, done: 0 }]);
  });

  it("reports when the next milestone has nothing queued, and when the roadmap is finished", async () => {
    const t = await createTrack(db, { title: "Piano", milestones: ["Scales", "Chords"] });
    const r = await completeMilestone(db, t.id, 0);
    expect(r.next).toEqual({ index: 1, title: "Chords", queued: 0 });
    expect((await completeMilestone(db, t.id, 1)).next).toBeNull();
    await expect(completeMilestone(db, t.id, 5)).rejects.toThrow(/milestone not found/);

    // A new milestone becomes current; on a paused track there's no offer.
    await updateTrack(db, t.id, { addMilestones: ["Songs"] });
    const song = (await addLearningItem(db, { title: "Let it be", trackId: t.id }, NOW)).item;
    expect(song.milestoneIndex).toBe(2);
    await updateLearningItem(db, song.id, { status: "done" }, NOW);
    await updateTrack(db, t.id, { status: "paused" });
    expect(await milestoneReadyToClose(db, song.id)).toBeNull();
    await updateTrack(db, t.id, { status: "active" });
    expect((await milestoneReadyToClose(db, song.id))?.title).toBe("Songs");
  });

  it("no offer for items without a milestone", async () => {
    const loose = (await addLearningItem(db, { title: "Random talk" }, NOW)).item;
    await updateLearningItem(db, loose.id, { status: "done" }, NOW);
    expect(await milestoneReadyToClose(db, loose.id)).toBeNull();
  });
});
