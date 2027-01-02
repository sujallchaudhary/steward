import { type DB, createTask, integrations, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decryptJson, encryptJson, sign, verify } from "../src/crypto.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { RuntimeConfig } from "../src/config.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { finishedTurn } from "./turn-helpers.ts";

let db: DB;
let close: () => Promise<void>;
const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-16T05:00:00Z");
let app: ReturnType<typeof createHttpApp>;
let store: IntegrationStore;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  store = new IntegrationStore(db, SECRET);
  app = createHttpApp({
    db,
    env: { APP_SECRET: SECRET, PUBLIC_URL: "https://steward.example.com" },
    config: await RuntimeConfig.load(store, {}),
    store,
    google: { clientId: "cid.apps.googleusercontent.com", clientSecret: "gsecret", publicUrl: "https://steward.example.com" },
    log: pino({ level: "silent" }),
    chat: async (t) => `echo ${t}`,
    now: () => NOW,
  });
});
afterAll(() => close());

async function login(): Promise<string> {
  const link = await createLoginLink(db, "https://steward.example.com", NOW);
  // Behind a TLS-terminating proxy: the cookie is Secure because the browser used https.
  const res = await app.request(link.replace("https://steward.example.com", ""), { headers: { host: "steward.example.com", "x-forwarded-proto": "https" } });
  expect(res.status).toBe(302);
  const cookie = res.headers.get("set-cookie") ?? "";
  expect(cookie).toMatch(/HttpOnly/i);
  expect(cookie).toMatch(/Secure/i);
  return cookie.split(";")[0]!;
}

describe("auth", () => {
  it("rejects API calls without a session", async () => {
    const res = await app.request("/api/overview");
    expect(res.status).toBe(401);
    expect(((await res.json()) as { hint: string }).hint).toMatch(/\/login/);
  });

  it("one-time links work once", async () => {
    const link = (await createLoginLink(db, "https://steward.example.com", NOW)).replace("https://steward.example.com", "");
    expect((await app.request(link)).status).toBe(302);
    expect((await app.request(link)).status).toBe(401);
  });

  it("serves the overview, tasks and chat once signed in", async () => {
    const cookie = await login();
    await createTask(db, { title: "Ship Phase 1", priority: 2 }, NOW);
    const overview = (await (await app.request("/api/overview", { headers: { cookie } })).json()) as {
      day: { date: string; ranked: Array<{ title: string }> };
      free: unknown[];
    };
    expect(overview.day.date).toBe("2026-12-16");
    expect(overview.day.ranked[0]?.title).toBe("Ship Phase 1");

    const created = await app.request("/api/tasks", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ title: "Book dentist", due: "2026-12-18" }),
    });
    expect(created.status).toBe(201);

    const chat = await app.request("/api/chat", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    expect((await finishedTurn(app, cookie, chat)).reply).toBe("echo hi");
  });

  it("validates settings", async () => {
    const cookie = await login();
    const bad = await app.request("/api/settings", {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "Mars/Base" }),
    });
    expect(bad.status).toBe(400);
    const ok = await app.request("/api/settings", {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ settings: { nudgeBudget: 2, quietHours: { start: "23:00", end: "07:30" } } }),
    });
    expect(((await ok.json()) as { settings: { nudgeBudget: number; morningBriefTime: string } }).settings).toMatchObject({
      nudgeBudget: 2,
      morningBriefTime: "08:00",
    });
  });

  it("sets and clears rhythm overrides, and shows what was learned", async () => {
    const cookie = await login();
    const patch = (settings: unknown) =>
      app.request("/api/settings", { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ settings }) });
    type R = { settings: { lunchStart?: string | null; workEndTime?: string | null }; rhythm: { lunch: { start: number; source: string }; workEnd: { minute: number; source: string }; learned: { lunch: unknown } } };
    expect((await patch({ lunchMinutes: 5 })).status).toBe(400);
    const set = (await (await patch({ lunchStart: "13:10", lunchMinutes: 40, workEndTime: "18:30" })).json()) as R;
    expect(set.settings).toMatchObject({ lunchStart: "13:10", workEndTime: "18:30" });
    expect(set.rhythm.lunch).toMatchObject({ start: 13 * 60 + 10, source: "override" });
    expect(set.rhythm.workEnd).toEqual({ minute: 18 * 60 + 30, source: "override" });
    expect(set.rhythm.learned.lunch).toBeNull(); // no activity data yet
    await patch({ lunchStart: null, lunchMinutes: null, workEndTime: null });
    const got = (await (await app.request("/api/settings", { headers: { cookie } })).json()) as R;
    expect(got.settings.lunchStart).toBeNull();
    expect(got.rhythm.lunch.source).toBe("default");
    expect(got.rhythm.workEnd.source).toBe("default");
  });
});

describe("habits and working hours", () => {
  it("adds, edits, pauses and archives habits; validates them", async () => {
    const cookie = await login();
    const req = (path: string, method: string, body?: unknown) =>
      app.request(path, { method, headers: { cookie, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    type H = { id: string; title: string; days: string; minMin: number; maxMin: number; active: boolean; archivedAt: string | null };
    const created = await req("/api/habits", "POST", { title: "Run", days: "weekly:FR,MO", idealTime: "07:00", minMin: 20, maxMin: 40, energy: "high" });
    expect(created.status).toBe(201);
    const run = (await created.json()) as H;
    expect(run).toMatchObject({ title: "Run", days: "weekly:MO,FR", minMin: 20, maxMin: 40, active: true });
    expect((await req("/api/habits", "POST", { title: "Bad", minMin: 50, maxMin: 20 })).status).toBe(400);
    expect((await req("/api/habits", "POST", { title: "Bad", days: "monthly:3" })).status).toBe(400);
    const paused = (await (await req(`/api/habits/${run.id}`, "PATCH", { active: false })).json()) as H;
    expect(paused.active).toBe(false);
    const archived = (await (await req(`/api/habits/${run.id.slice(0, 8)}/archive`, "POST")).json()) as H;
    expect(archived.archivedAt).not.toBeNull();
    expect(((await (await req("/api/habits", "GET")).json()) as H[]).map((h) => h.title)).toEqual([]);
    expect(((await (await req("/api/habits?all=1", "GET")).json()) as H[]).map((h) => h.title)).toEqual(["Run"]);
  });

  it("saves per-weekday working hours and the post-meeting buffer", async () => {
    const cookie = await login();
    const patch = (settings: unknown) =>
      app.request("/api/settings", { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ settings }) });
    expect((await patch({ workHours: { FR: { start: "15:00", end: "09:00" } } })).status).toBe(400);
    expect((await patch({ workHours: { XX: null } })).status).toBe(400);
    expect((await patch({ postMeetingBufferMin: 90 })).status).toBe(400);
    const ok = (await (await patch({ workHours: { FR: { start: "09:00", end: "15:00" }, SA: null }, postMeetingBufferMin: 15 })).json()) as { settings: Record<string, unknown> };
    expect(ok.settings).toMatchObject({ workHours: { FR: { start: "09:00", end: "15:00" }, SA: null }, postMeetingBufferMin: 15 });
    await patch({ workHours: null, postMeetingBufferMin: 10 });
  });
});

describe("schedule pins", () => {
  it("shows pinned blocks in the overview and unpins them", async () => {
    const cookie = await login();
    const { buildDayContext, pinBlock } = await import("@steward/core");
    const { pin } = await pinBlock(db, await buildDayContext(db, NOW), { title: "Gym", start: 18 * 60 });
    const overview = (await (await app.request("/api/overview", { headers: { cookie } })).json()) as {
      day: { plan: { schedule: { blocks: Array<{ title: string; pinned?: boolean; pinId?: string }> } } };
    };
    expect(overview.day.plan.schedule.blocks.find((b) => b.title === "Gym")).toMatchObject({ pinned: true, pinId: pin.id });
    const res = await app.request(`/api/schedule/pins/${pin.id}/unpin`, { method: "POST", headers: { cookie } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { blocks: Array<{ title: string }> }).blocks.some((b) => b.title === "Gym")).toBe(false);
    expect((await app.request(`/api/schedule/pins/${pin.id}/unpin`, { method: "POST", headers: { cookie } })).status).toBe(404);
  });
  it("serves the week ahead with deadline risk", async () => {
    const cookie = await login();
    const t = await createTask(db, { title: "Visa forms", estMin: 60, dueAt: new Date("2026-12-18T12:30:00Z") }, NOW);
    const res = await app.request("/api/outlook", { headers: { cookie } });
    expect(res.status).toBe(200);
    const o = (await res.json()) as { days: Array<{ date: string }>; risks: Array<{ taskId: string; status: string }>; wontFit: unknown[] };
    expect(o.days).toHaveLength(6);
    expect(o.days[0]!.date).toBe("2026-12-17");
    expect(o.risks.find((r) => r.taskId === t.id)?.status).toBe("on_track");
  });
});

describe("connectors", () => {
  it("stores the Nace key encrypted and reports status", async () => {
    const cookie = await login();
    const bad = await app.request("/api/config/nace", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ values: { apiKey: "sk-something-else" } }),
    });
    expect(bad.status).toBe(400);
    const ok = await app.request("/api/config/nace", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ values: { apiKey: "nace_sk_test1234567890" } }),
    });
    expect(ok.status).toBe(200);
    expect(JSON.stringify(await ok.json())).not.toContain("nace_sk_test"); // secrets never go back to the browser
    const [row] = await db.select().from(integrations);
    expect(row?.credentialsEnc).not.toContain("nace_sk_test"); // encrypted at rest
    expect((await store.get<{ apiKey: string }>("nace"))?.credentials?.apiKey).toBe("nace_sk_test1234567890");

    const list = (await (await app.request("/api/connectors", { headers: { cookie } })).json()) as Array<{ id: string; status: string }>;
    expect(list.find((c) => c.id === "nace")?.status).toBe("connected");
    expect(list.find((c) => c.id === "google")?.status).toBe("disconnected");
  });

  it("starts Google OAuth (own client) with a single-use state and the right redirect URI", async () => {
    const cookie = await login();
    const res = await app.request("/connectors/google/start", { headers: { cookie } });
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location")!);
    expect(url.hostname).toBe("accounts.google.com");
    expect(url.searchParams.get("redirect_uri")).toBe("https://steward.example.com/connectors/google/callback");
    expect(url.searchParams.get("access_type")).toBe("offline");
    const state = url.searchParams.get("state")!;
    expect(state.length).toBeGreaterThanOrEqual(32);

    const forged = await app.request("/connectors/google/callback?code=x&state=forged.state", { headers: { cookie } });
    expect(forged.status).toBe(400);
    // Google said no: the state is used up either way.
    const denied = await app.request(`/connectors/google/callback?error=access_denied&state=${state}`, { headers: { cookie } });
    expect(denied.headers.get("location")).toBe("/connectors?error=access_denied");
    expect((await app.request(`/connectors/google/callback?code=x&state=${state}`, { headers: { cookie } })).status).toBe(400);
  });
});

describe("crypto", () => {
  it("round-trips and detects tampering", () => {
    const blob = encryptJson(SECRET, { refresh_token: "abc" });
    expect(decryptJson<{ refresh_token: string }>(SECRET, blob).refresh_token).toBe("abc");
    const tampered = blob.slice(0, -2) + (blob.endsWith("A") ? "BB" : "AA");
    expect(() => decryptJson(SECRET, tampered)).toThrow();
    const token = sign(SECRET, "owner", 1000, 0);
    expect(verify(SECRET, token, 500)).toBe("owner");
    expect(verify(SECRET, token, 2000)).toBeNull(); // expired
    expect(verify("x".repeat(40), token, 500)).toBeNull(); // wrong key
  });
});

describe("memory API", () => {
  it("adds, edits (keeping history), lists and exports memories", async () => {
    const cookie = await login();
    const json = { cookie, "content-type": "application/json" };
    const add = await app.request("/api/memory", { method: "POST", headers: json, body: JSON.stringify({ text: "No meetings before 10", kind: "preference" }) });
    expect(add.status).toBe(200);
    const { memory } = (await add.json()) as { memory: { id: string } };

    const edit = await app.request(`/api/memory/${memory.id}`, { method: "PATCH", headers: json, body: JSON.stringify({ text: "No meetings before 11", until: "2027-01-31" }) });
    expect(edit.status).toBe(200);
    const list = (await (await app.request("/api/memory", { headers: { cookie } })).json()) as { current: Array<{ text: string; expiresAt: string | null }>; archive: Array<{ text: string; retiredReason: string }> };
    expect(list.current.find((m) => m.text === "No meetings before 11")?.expiresAt).toBeTruthy();
    expect(list.archive.find((m) => m.text === "No meetings before 10")?.retiredReason).toBe("superseded");

    const bad = await app.request("/api/memory", { method: "POST", headers: json, body: JSON.stringify({ text: "pin 4111 1111 1111 1111", kind: "fact" }) });
    expect(bad.status).toBe(400);

    const exp = await app.request("/api/memory/export", { headers: { cookie } });
    expect(exp.headers.get("content-disposition")).toMatch(/steward-memory-/);
    const body = (await exp.json()) as { memories: unknown[]; notes: Array<Record<string, unknown>> };
    expect(body.memories.length).toBeGreaterThanOrEqual(2);
    expect(body.notes.every((n) => !("search" in n))).toBe(true);
  });
});

describe("help in the dashboard chat", () => {
  it("answers /help without the agent and keeps it in the conversation", async () => {
    const cookie = await login();
    const res = await app.request("/api/chat", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ text: "/help calendar" }) });
    const { reply } = (await res.json()) as { reply: string };
    expect(reply).toMatch(/^Calendar\n/);
    const msgs = (await (await app.request("/api/messages", { headers: { cookie } })).json()) as Array<{ role: string; content: string }>;
    expect(msgs.slice(-2).map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs.at(-1)!.content).toBe(reply);
  });
});


describe("reflective check-ins API", () => {
  it("toggles check-ins, manages the watch list (archive, never delete) and lists beats", async () => {
    const cookie = await login();
    const json = { cookie, "content-type": "application/json" };
    const patched = await app.request("/api/settings", { method: "PATCH", headers: json, body: JSON.stringify({ settings: { reflectiveCheckins: false, maxBeatsPerDay: 3, mutedNudgeTypes: ["heartbeat"] } }) });
    expect(patched.status).toBe(200);
    expect((await app.request("/api/settings", { method: "PATCH", headers: json, body: JSON.stringify({ settings: { maxBeatsPerDay: 9 } }) })).status).toBe(400);
    const beats = (await (await app.request("/api/heartbeats", { headers: { cookie } })).json()) as { enabled: boolean; maxPerDay: number; today: number; beats: unknown[] };
    expect(beats).toEqual({ enabled: false, maxPerDay: 3, today: 0, beats: [] });

    const added = await app.request("/api/watch", { method: "POST", headers: json, body: JSON.stringify({ text: "Call mom this week" }) });
    expect(added.status).toBe(201);
    const item = (await added.json()) as { id: string; source: string };
    expect(item.source).toBe("dashboard");
    expect((await app.request(`/api/watch/${item.id}/archive`, { method: "POST", headers: json })).status).toBe(200);
    expect(await (await app.request("/api/watch", { headers: { cookie } })).json()).toEqual([]);
    const all = (await (await app.request("/api/watch?all=1", { headers: { cookie } })).json()) as Array<{ active: boolean }>;
    expect(all).toHaveLength(1);
    expect(all[0]!.active).toBe(false);
    await updateProfile(db, { settings: { reflectiveCheckins: true, maxBeatsPerDay: 6, mutedNudgeTypes: [] } });
  });
});
