import type Anthropic from "@anthropic-ai/sdk";
import { type DB, addLearningItem, getRecallCard, recallCards, reviewRecallCard, saveLensCards, updateLearningItem, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleButton, startQuiz } from "../src/buttons.ts";
import { RuntimeConfig } from "../src/config.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";

let db: DB;
let close: () => Promise<void>;
const SECRET = "s".repeat(40);
const SAVED = new Date("2026-12-10T10:00:00Z");
const NOW = new Date("2026-12-16T05:00:00Z"); // 10:30 in Kolkata
const TAKEAWAY = "Caches trade memory for speed; invalidation is the hard part.";

/** A fake cheap model that always proposes the same split. */
const splitter = {
  beta: {
    messages: {
      parse: async () => ({
        model: "claude-haiku-5-5",
        stop_reason: "end_turn",
        usage: { input_tokens: 100, output_tokens: 40 },
        parsed_output: {
          cards: [
            { prompt: "What do caches trade for speed?", answer: "Memory" },
            { prompt: "What is the hard part of caching?", answer: "Invalidation" },
          ],
        },
      }),
    },
  },
} as unknown as Anthropic;
const deps = (withLlm = false) => ({ db, tz: async () => "Asia/Kolkata", llm: withLlm ? () => ({ db, client: splitter, now: () => NOW }) : undefined });

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(recallCards);
  await updateProfile(db, { timezone: "Asia/Kolkata", settings: { recallDailyCap: 10, recallRetention: 0.9 } });
});

async function item(title: string, takeaway = TAKEAWAY, at = SAVED) {
  const { item } = await addLearningItem(db, { title }, at);
  await updateLearningItem(db, item.id, { status: "done", takeaway }, at);
  const [main] = await db.select().from(recallCards).where(eq(recallCards.learningItemId, item.id));
  return { item, main: main! };
}

/** A reviewed card one lapse away from being a leech. */
async function nearlyLeech(cardId: string) {
  let r = await reviewRecallCard(db, cardId, "good", SAVED);
  while (r.card.fsrs.state !== 2) r = await reviewRecallCard(db, cardId, "good", r.card.dueAt);
  await db.update(recallCards).set({ fsrs: { ...r.card.fsrs, lapses: 5 }, dueAt: NOW }).where(eq(recallCards.id, cardId));
}

describe("leeches in chat", () => {
  it("the lapse that crosses the threshold pauses the card and offers Rewrite / Split / Drop", async () => {
    const { main } = await item("Caching talk");
    await nearlyLeech(main.id);
    const ref = main.id.slice(0, 8);
    const r = await handleButton(deps(), `q:${ref}:1`, NOW);
    expect(r.toast).toMatch(/I'll ask again/);
    expect(r.replies[0]!.text).toMatch(/slipped 6 times, so I've paused it/);
    expect(r.replies[0]!.buttons![0]!.map((b) => b.data)).toEqual([`ql:${ref}:rw`, `ql:${ref}:sp`, `ql:${ref}:dr`]);
    expect((await getRecallCard(db, ref)).leechAt).toEqual(NOW);

    // Rewrite hands over to the agent (which saves with quiz_fix).
    const rw = await handleButton(deps(), `ql:${ref}:rw`, NOW);
    expect(rw.follow).toMatch(new RegExp(`recall card ${ref} keeps slipping[\\s\\S]*quiz_fix`));

    // Split without a model: honest fallback with Rewrite / Drop.
    const noModel = await handleButton(deps(), `ql:${ref}:sp`, NOW);
    expect(noModel.toast).toBe("Couldn't split it right now");
    expect(noModel.replies[0]!.buttons![0]!.map((b) => b.data)).toEqual([`ql:${ref}:rw`, `ql:${ref}:dr`]);

    // Split with the cheap model: 2 validated cards replace it.
    const sp = await handleButton(deps(true), `ql:${ref}:sp`, NOW);
    expect(sp.toast).toBe("✂️ Split into 2 cards");
    expect(sp.replies[0]!.text).toMatch(/1\. What do caches trade for speed\?\n2\. What is the hard part of caching\?/);
    expect((await getRecallCard(db, ref)).droppedAt).toEqual(NOW);
    expect((await handleButton(deps(), `ql:${ref}:dr`, NOW)).toast).toMatch(/already retired/);
  });

  it("drop retires a leech for good", async () => {
    const { main } = await item("Drop me");
    await nearlyLeech(main.id);
    const ref = main.id.slice(0, 8);
    await handleButton(deps(), `q:${ref}:1`, NOW);
    expect((await handleButton(deps(), `ql:${ref}:dr`, NOW)).toast).toMatch(/Dropped/);
    const card = await getRecallCard(db, ref);
    expect(card.droppedAt).toEqual(NOW);
    expect(card.leechAt).toBeNull();
  });
});

describe("/quiz with several cards per item", () => {
  it("never asks two cards of the same item back to back, and stops at the daily cap", async () => {
    const a = await item("Item A", "Caches trade memory for speed; invalidation is the hard part.", SAVED);
    const b = await item("Item B", "Indexes speed up reads and slow down writes.", new Date(SAVED.getTime() + 60_000));
    await item("Item C", "Logs are written before data.", new Date(SAVED.getTime() + 120_000));
    await saveLensCards(db, a.item.id, [{ lens: "cause", prompt: "Why are caches fast?", answer: "They trade memory for speed" }], SAVED);
    await updateProfile(db, { settings: { recallDailyCap: 3 } });

    let r = await startQuiz(db, NOW);
    const items: string[] = [];
    for (let i = 0; i < 5 && r.replies.at(-1)?.buttons; i++) {
      const show = r.replies.at(-1)!.buttons![0]![0]!.data;
      const card = await getRecallCard(db, show.split(":")[1]!);
      items.push(card.learningItemId);
      const revealed = await handleButton(deps(), show, NOW);
      r = await handleButton(deps(), revealed.replies[0]!.buttons![0]![2]!.data, NOW); // Good
    }
    expect(items).toHaveLength(3);
    expect(items[0]).not.toBe(items[1]);
    expect(items[1]).not.toBe(items[2]);
    expect(items).toContain(a.item.id);
    expect(items).toContain(b.item.id);
    expect(r.replies.at(-1)!.text).toMatch(/today's 3 reviews done/);
  });

  it("after missing a lens card, shows the whole takeaway and its source", async () => {
    const a = await item("Lens source");
    const [lens] = await saveLensCards(db, a.item.id, [{ lens: "cause", prompt: "Why are caches fast?", answer: "They trade memory for speed" }], SAVED);
    const r = await handleButton(deps(), `q:${lens!.id.slice(0, 8)}:1`, NOW);
    expect(r.replies[0]!.text).toBe(`📖 From “Lens source”: ${TAKEAWAY}`);
  });
});

describe("dashboard API", () => {
  let app: ReturnType<typeof createHttpApp>;
  let cookie: string;
  beforeAll(async () => {
    const store = new IntegrationStore(db, SECRET);
    app = createHttpApp({
      db,
      env: { APP_SECRET: SECRET, PUBLIC_URL: "https://steward.example.com" },
      config: await RuntimeConfig.load(store, {}),
      store,
      google: { clientId: "x", clientSecret: "y", publicUrl: "https://steward.example.com" },
      log: pino({ level: "silent" }),
      llm: () => ({ db, client: splitter, now: () => NOW }),
      now: () => NOW,
    });
    const link = await createLoginLink(db, "https://steward.example.com", NOW);
    const res = await app.request(link.replace("https://steward.example.com", ""));
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  });
  const call = (path: string, method = "GET", body?: unknown) =>
    app.request(path, { method, headers: { cookie, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });

  it("validates the recall settings", async () => {
    expect((await call("/api/settings", "PATCH", { settings: { recallRetention: 0.99 } })).status).toBe(400);
    expect((await call("/api/settings", "PATCH", { settings: { recallDailyCap: 0 } })).status).toBe(400);
    const ok = (await (await call("/api/settings", "PATCH", { settings: { recallRetention: 0.85, recallDailyCap: 20 } })).json()) as { settings: Record<string, number> };
    expect(ok.settings).toMatchObject({ recallRetention: 0.85, recallDailyCap: 20 });
  });

  it("rate returns the miss context and leech flag; leeches can be rewritten, split or dropped", async () => {
    const { main } = await item("Deck item");
    await nearlyLeech(main.id);
    const res = await call(`/api/recall/${main.id}/rate`, "POST", { rating: "again" });
    const rated = (await res.json()) as { leech: boolean; missed: { takeaway: string; itemTitle: string; related: null } };
    expect(res.status, JSON.stringify(rated)).toBe(200);
    expect(rated.leech).toBe(true);
    expect(rated.missed).toMatchObject({ takeaway: TAKEAWAY, itemTitle: "Deck item", related: null });

    const deck = (await (await call("/api/recall")).json()) as { leeches: Array<{ id: string; answer: string }>; status: { leeches: number; dailyCap: number } };
    expect(deck.leeches.map((l) => l.id)).toEqual([main.id]);
    expect(deck.status).toMatchObject({ leeches: 1 });

    expect((await call(`/api/recall/${main.id}/rewrite`, "POST", { prompt: "Caches trade memory for speed?", answer: "Caches trade memory for speed" })).status).toBe(400); // gives it away
    const rw = (await (await call(`/api/recall/${main.id}/rewrite`, "POST", { prompt: "Which part of caching is hardest?", answer: "Invalidation" })).json()) as { prompt: string };
    expect(rw.prompt).toBe("Which part of caching is hardest?");
    expect(((await (await call("/api/recall")).json()) as { leeches: unknown[] }).leeches).toHaveLength(0);

    const split = (await (await call(`/api/recall/${main.id}/split`, "POST")).json()) as { cards: Array<{ id: string }> };
    expect(split.cards).toHaveLength(2);
    const dropped = (await (await call(`/api/recall/${split.cards[0]!.id}/drop`, "POST")).json()) as { droppedAt: string };
    expect(dropped.droppedAt).toBe(NOW.toISOString());
  });
});
