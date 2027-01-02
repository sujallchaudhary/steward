import { STOPPED_TEXT, type TurnProgress } from "@steward/brain";
import { type DB, appendMessage, messages, recordTrace, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ChatTurns, type TurnEvent } from "../src/chat-turns.ts";
import { sign } from "../src/crypto.ts";
import { EventBus } from "../src/events.ts";
import { createHttpApp } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { finishedTurn, waitForTurn } from "./turn-helpers.ts";

let db: DB;
let close: () => Promise<void>;
const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-16T05:00:00Z");
const cookie = `steward_session=${sign(SECRET, "owner", 60 * 60_000, NOW.getTime())}`;
const THOUGHT = "Thinking about which memories to update first.";
const TOOL_INPUT = "geniffy-private-detail";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(messages);
});

type Live = { onProgress: (e: TurnProgress) => void; signal: AbortSignal };
type Chat = (text: string, images: unknown, live?: Live) => Promise<string>;

/** Stands in for the agent: stores the turn like respond() does and reports progress on the way. */
const agentLike: Chat = async (text, _images, live) => {
  await appendMessage(db, "user", text, undefined, NOW);
  live?.onProgress({ kind: "thinking", delta: THOUGHT.slice(0, 10) });
  live?.onProgress({ kind: "thinking", delta: THOUGHT.slice(10) });
  live?.onProgress({ kind: "step", id: "s1", tool: "remember", label: "Saving a memory", status: "running" });
  await new Promise((r) => setTimeout(r, 5));
  live?.onProgress({ kind: "step", id: "s1", tool: "remember", label: "Saving a memory", status: "ok", ms: 5 });
  live?.onProgress({ kind: "text", delta: "Updated " });
  live?.onProgress({ kind: "text", delta: "3 memories." });
  await appendMessage(db, "assistant", "Updated 3 memories.", undefined, NOW);
  return "Updated 3 memories.";
};

function setup(chat: Chat = agentLike) {
  const bus = new EventBus();
  const events: TurnEvent[] = [];
  bus.subscribeTurns((e) => events.push(e));
  const app = createHttpApp({
    db,
    env: { APP_SECRET: SECRET, PUBLIC_URL: "https://steward.example.com" },
    store: new IntegrationStore(db, SECRET),
    google: { clientId: "", clientSecret: "", publicUrl: "https://steward.example.com" },
    log: pino({ level: "silent" }),
    chat: chat as never,
    bus,
    now: () => NOW,
  });
  const post = (text: string) => app.request("/api/chat", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ text }) });
  return { app, bus, events, post };
}

describe("GET /api/events", () => {
  it("sends proxy-safe headers and a first event at once", async () => {
    const { app } = setup();
    const res = await app.request("/api/events", { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(res.headers.get("content-encoding")).toBeNull();
    const reader = res.body!.getReader();
    let first = "";
    while (!first.includes("event: ready")) first += new TextDecoder().decode((await reader.read()).value);
    expect(first.startsWith(": connected")).toBe(true);
    await reader.cancel();
  });

  it("forwards turn events", async () => {
    const { app, bus } = setup();
    const res = await app.request("/api/events", { headers: { cookie } });
    const reader = res.body!.getReader();
    let got = "";
    while (!got.includes("event: ready")) got += new TextDecoder().decode((await reader.read()).value);
    bus.emitTurn({ turnId: "t1", kind: "step", step: { id: "s1", tool: "recall", label: "Searching memory", status: "running" } });
    while (!got.includes("event: turn")) got += new TextDecoder().decode((await reader.read()).value);
    expect(got).toContain('"label":"Searching memory"');
    await reader.cancel();
  });
});

describe("POST /api/chat (background turns)", () => {
  it("returns 202 with a turn id; the turn's steps and reply are readable and the reply is stored once", async () => {
    const { app, events, post } = setup();
    const res = await post("update all memory to geniffy");
    const turn = await finishedTurn(app, cookie, res);
    expect(turn).toMatchObject({ status: "done", reply: "Updated 3 memories.", error: null, thinking: "", text: "" });
    expect(turn.steps).toEqual([{ id: "s1", tool: "remember", label: "Saving a memory", status: "ok", ms: 5 }]);

    // Events in order; text/thinking deltas batched (≈100 ms) with their offsets.
    expect(events.map((e) => (e.kind === "step" ? `step:${e.step.status}` : e.kind))).toEqual(["start", "thinking", "step:running", "step:ok", "text", "done"]);
    const thinking = events.find((e) => e.kind === "thinking") as { delta: string; at: number };
    expect(thinking).toMatchObject({ delta: THOUGHT, at: 0 });
    expect(events.at(-1)).toMatchObject({ kind: "done", status: "done", reply: "Updated 3 memories." });
    expect(new Set(events.map((e) => e.turnId))).toEqual(new Set([turn.id]));

    const stored = await db.select().from(messages);
    expect(stored.map((m) => m.content)).toEqual(["update all memory to geniffy", "Updated 3 memories."]);
    // The thinking summary is display-only.
    expect(JSON.stringify(stored)).not.toContain("which memories");
  });

  it("answers /help and /new at once, without a turn", async () => {
    const { post } = setup();
    const help = await post("/help");
    expect(help.status).toBe(200);
    expect(((await help.json()) as { reply: string }).reply).toBeTruthy();
    const fresh = await post("/new");
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toHaveProperty("newSession");
  });

  it("runs one dashboard turn at a time (409), reports the running one, and can stop it", async () => {
    let release!: () => void;
    const slow: Chat = async (text, _i, live) => {
      await appendMessage(db, "user", text, undefined, NOW);
      live?.onProgress({ kind: "step", id: "s9", tool: "mcp__notion__search", label: "Using Notion: search", status: "running" });
      await new Promise<void>((resolve) => {
        release = resolve;
        live?.signal.addEventListener("abort", () => resolve());
      });
      if (live?.signal.aborted) {
        await appendMessage(db, "assistant", STOPPED_TEXT, undefined, NOW);
        return STOPPED_TEXT;
      }
      return "done";
    };
    const { app, post } = setup(slow);
    const first = await post("search notion for the plan");
    expect(first.status).toBe(202);
    const { turnId } = (await first.json()) as { turnId: string };

    const busy = await post("and another thing");
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ turnId, error: expect.stringMatching(/Still working/) });

    const current = (await (await app.request("/api/chat/turns/current", { headers: { cookie } })).json()) as { turn: { id: string; steps: unknown[] } };
    expect(current.turn.id).toBe(turnId);
    expect(current.turn.steps).toHaveLength(1);

    const stop = await app.request(`/api/chat/turns/${turnId}/stop`, { method: "POST", headers: { cookie } });
    expect(await stop.json()).toEqual({ stopped: true });
    const t = await waitForTurn(app, cookie, turnId);
    expect(t).toMatchObject({ status: "stopped", reply: STOPPED_TEXT });
    expect(t.steps[0]!.status).toBe("error"); // unfinished, not spinning forever
    expect((await db.select().from(messages)).map((m) => m.content)).toEqual(["search notion for the plan", STOPPED_TEXT]);
    expect(((await (await app.request("/api/chat/turns/current", { headers: { cookie } })).json()) as { turn: unknown }).turn).toBeNull();
    release?.();
  });

  it("turns a failed turn into an error with the reason, not an endless spinner", async () => {
    const { app, events, post } = setup(async () => {
      throw new Error("The model provider is overloaded. Try again in a minute.");
    });
    const t = await finishedTurn(app, cookie, await post("hi"));
    expect(t).toMatchObject({ status: "error", error: "The model provider is overloaded. Try again in a minute.", reply: null });
    expect(events.at(-1)).toMatchObject({ kind: "error", error: expect.stringMatching(/overloaded/) });
  });

  it("404s a turn it doesn't know", async () => {
    const { app } = setup();
    expect((await app.request("/api/chat/turns/nope", { headers: { cookie } })).status).toBe(404);
  });
});

describe("turn registry", () => {
  it("never puts tool arguments or output in events, and forgets finished turns after a while", async () => {
    let t = 0;
    const events: TurnEvent[] = [];
    const turns = new ChatTurns({
      now: () => t,
      keepMs: 1000,
      emit: (e) => events.push(e),
      run: async (_text, _images, live) => {
        // The agent only ever reports labels; make sure nothing else leaks through the registry either.
        live.onProgress({ kind: "step", id: "a", tool: "remember", label: "Saving a memory", status: "running" });
        live.onProgress({ kind: "step", id: "a", tool: "remember", label: "Saving a memory", status: "ok", ms: 3 });
        return `Saved (not ${TOOL_INPUT})`.slice(0, 5);
      },
    });
    const s = turns.start("remember this");
    await turns.settled(s.id);
    expect(JSON.stringify(events)).not.toContain(TOOL_INPUT);
    expect(turns.get(s.id)?.status).toBe("done");
    t = 5000;
    expect(turns.get(s.id)).toBeNull();
  });
});

describe("GET /api/messages", () => {
  it("lists a reply's steps as labels and durations from its trace", async () => {
    const { app } = setup();
    const a = await appendMessage(db, "assistant", "Done.", undefined, NOW);
    await recordTrace(db, { at: NOW, route: "chat", assistantMessageId: a.id, tools: [{ name: "list_tasks", ok: true, ms: 420 }, { name: "remember", ok: false }] });
    const rows = (await (await app.request("/api/messages", { headers: { cookie } })).json()) as Array<{ id: number; steps?: unknown }>;
    expect(rows.find((r) => r.id === a.id)?.steps).toEqual([
      { label: "Checking your tasks", ok: true, ms: 420 },
      { label: "Saving a memory", ok: false },
    ]);
  });
});
