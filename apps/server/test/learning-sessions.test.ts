import { type DB, addLearningItem, createTrack, currentMode, learningItems, learningTracks, shortId, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleButton } from "../src/buttons.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T05:00:00Z");
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

const deps = () => ({ db, tz: async () => "Asia/Kolkata" });
const item = async (id: string) => (await db.select().from(learningItems).where(eq(learningItems.id, id)))[0]!;
const track = async (id: string) => (await db.select().from(learningTracks).where(eq(learningTracks.id, id)))[0]!;

describe("learning session buttons", () => {
  it("start shows a session goal; finishing the last item of a milestone asks the check questions and offers to close it", async () => {
    const t = await createTrack(db, { title: "Rust", milestones: ["Ownership", "Traits"] });
    const a = (await addLearningItem(db, { title: "Rust Book ch. 4", type: "article", estMin: 30, trackId: t.id }, NOW)).item;
    const b = (await addLearningItem(db, { title: "Borrowing video", type: "video", trackId: t.id }, NOW)).item;

    const start = await handleButton(deps(), `l:${shortId(a.id)}:start`, NOW);
    expect(start.replies[0]!.text).toContain("🎯 Goal: Read “Rust Book ch. 4” in about 30 minutes");
    expect(start.replies[0]!.text).toContain("Milestone: Ownership");
    const started = await item(a.id);
    expect(started.status).toBe("in_progress");
    expect(started.checkQuestions).toHaveLength(2);
    expect((await currentMode(db, NOW))?.kind).toBe("focus");

    // Another item still serves "Ownership": no offer yet.
    const doneA = await handleButton(deps(), `l:${shortId(a.id)}:done`, NOW);
    expect(doneA.replies).toHaveLength(1);
    expect(doneA.replies[0]!.text).toContain(`1. ${started.checkQuestions[0]}`);
    expect(doneA.replies[0]!.text).toContain(`2. ${started.checkQuestions[1]}`);

    // Never started (no check questions): the generic takeaway line, then the offer.
    const doneB = await handleButton(deps(), `l:${shortId(b.id)}:done`, NOW);
    expect(doneB.replies[0]!.text).toMatch(/one thing you'll remember/);
    const offer = doneB.replies[1]!;
    expect(offer.text).toContain("Mark “Ownership” done?");
    expect(offer.buttons![0]!.map((x) => x.data)).toEqual([`lm:${shortId(t.id)}:yes:0`, `lm:${shortId(t.id)}:no:0`]);

    // Not yet: nothing changes.
    const no = await handleButton(deps(), offer.buttons![0]![1]!.data, NOW);
    expect(no.toast).toMatch(/stays open/);
    expect((await track(t.id)).roadmap[0]!.done).toBe(false);

    // Yes: ticks it, and says the next milestone has nothing queued (suggest, don't research).
    const yes = await handleButton(deps(), offer.buttons![0]![0]!.data, NOW);
    expect((await track(t.id)).roadmap[0]!.done).toBe(true);
    expect(yes.follow).toBeUndefined();
    expect(yes.replies[0]!.text).toContain("Next up in Rust: “Traits”. Nothing is queued for it yet.");
    const recs = yes.replies[0]!.buttons![0]![0]!.data;
    expect(recs).toBe(`lm:${shortId(t.id)}:recs:1`);
    const asked = await handleButton(deps(), recs, NOW);
    expect(asked.follow).toMatch(/What should I learn next for my Rust track .* milestone “Traits”/);

    // Items added now link to the new current milestone.
    expect((await addLearningItem(db, { title: "Traits chapter", trackId: t.id }, NOW)).item.milestoneIndex).toBe(1);
  });

  it("finishing the last milestone says so; bad milestone refs are handled", async () => {
    const t = await createTrack(db, { title: "Stats", milestones: ["Distributions"] });
    const last = await handleButton(deps(), `lm:${shortId(t.id)}:yes:0`, NOW);
    expect(last.replies[0]!.text).toMatch(/last milestone of Stats/);
    expect((await handleButton(deps(), `lm:${shortId(t.id)}:yes:x`, NOW)).toast).toMatch(/no longer exists/);
    expect((await handleButton(deps(), `lm:${shortId(t.id)}:yes:7`, NOW)).toast).toMatch(/milestone not found/);
  });
});

describe("dashboard start", () => {
  it("starting from the dashboard stores a session goal too", async () => {
    const store = new IntegrationStore(db, "s".repeat(40));
    const app = createHttpApp({
      db,
      env: { APP_SECRET: "s".repeat(40), PUBLIC_URL: "https://steward.example.com" },
      store,
      google: { clientId: "", clientSecret: "", publicUrl: "https://steward.example.com" },
      log: pino({ level: "silent" }),
      now: () => NOW,
    });
    const link = await createLoginLink(db, "https://steward.example.com", NOW);
    const cookie = (await app.request(link.replace("https://steward.example.com", ""))).headers.get("set-cookie")!.split(";")[0]!;
    const it = (await addLearningItem(db, { title: "Statistics podcast", type: "podcast" }, NOW)).item;
    const res = await app.request(`/api/learning/items/${it.id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ status: "in_progress" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; sessionGoal: string; checkQuestions: string[] };
    expect(body.status).toBe("in_progress");
    expect(body.sessionGoal).toMatch(/^Listen to “Statistics podcast”/);
    expect(body.checkQuestions).toHaveLength(2);
  });
});
