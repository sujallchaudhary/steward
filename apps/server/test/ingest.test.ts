import { type DB, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";

let db: DB;
let close: () => Promise<void>;
const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-16T05:00:00Z"); // 10:30 IST
let app: ReturnType<typeof createHttpApp>;
let cookie = "";
const wakes: string[] = [];

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  app = createHttpApp({
    db,
    env: { APP_SECRET: SECRET, PUBLIC_URL: "https://s.example.com", DAILY_LLM_BUDGET_USD: 2, PROACTIVE_DAILY_BUDGET_USD: 0.5, NACE_API_KEY: undefined, TELEGRAM_ALLOWED_CHAT_ID: 1 },
    store: new IntegrationStore(db, SECRET),
    google: { publicUrl: "https://s.example.com" },
    log: pino({ level: "silent" }),
    onWake: async () => wakes.push("wake"),
    now: () => NOW,
  });
  const link = (await createLoginLink(db, "https://s.example.com", NOW)).replace("https://s.example.com", "");
  cookie = (await app.request(link)).headers.get("set-cookie")!.split(";")[0]!;
});
afterAll(() => close());

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});
async function newDevice(kind: "mac" | "ios") {
  const res = await app.request("/api/devices", json({ name: kind === "mac" ? "MacBook" : "iPhone", kind }, { cookie }));
  return ((await res.json()) as { token: string; endpoints: { activity: string } }).token;
}

describe("ingest", () => {
  it("accepts activity from the Mac agent and shows it in the time summary", async () => {
    const token = await newDevice("mac");
    const res = await app.request(
      "/ingest/activity",
      json(
        {
          blocks: [
            { start: "2026-12-16T04:00:00Z", end: "2026-12-16T04:15:00Z", seconds: 800, source: "mac", device: "MacBook", app: "Cursor", domain: null },
            { start: "2026-12-16T04:15:00Z", end: "2026-12-16T04:30:00Z", seconds: 600, source: "mac", device: "MacBook", app: "Brave Browser", domain: "www.youtube.com" },
          ],
          health: { sources: { activitywatch: { status: "ok" }, screentime: { status: "missing", detail: "not installed" } }, agentVersion: "0.1.0" },
        },
        { authorization: `Bearer ${token}` },
      ),
    );
    expect(res.status).toBe(200);
    const time = (await (await app.request("/api/time", { headers: { cookie } })).json()) as {
      byCategory: Array<{ category: string; minutes: number }>;
    };
    expect(time.byCategory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: "deep_work", minutes: 13 }),
        expect.objectContaining({ category: "entertainment", minutes: 10 }),
      ]),
    );
    const devices = (await (await app.request("/api/devices", { headers: { cookie } })).json()) as Array<{
      status: string;
      tokenHash?: string;
      health: { sources: Record<string, { status: string }> };
    }>;
    expect(devices[0]?.status).toBe("ok"); // an optional source that isn't installed isn't a fault…
    expect(devices[0]?.health.sources.screentime?.status).toBe("missing"); // …but the hint is surfaced
    expect(devices[0]?.tokenHash).toBeUndefined(); // never exposed
  });

  it("rejects bad tokens, wrong device kinds and malformed bodies", async () => {
    expect((await app.request("/ingest/activity", json({ blocks: [] }, { authorization: "Bearer nope" }))).status).toBe(401);
    const ios = await newDevice("ios");
    expect((await app.request("/ingest/activity", json({ blocks: [] }, { authorization: `Bearer ${ios}` }))).status).toBe(403);
    expect((await app.request("/ingest/event", json({ event: "teleport" }, { authorization: `Bearer ${ios}` }))).status).toBe(400);
  });

  it("records Shortcuts events and treats Sleep focus off as a wake signal", async () => {
    const ios = await newDevice("ios");
    const auth = { authorization: `Bearer ${ios}` };
    expect((await app.request("/ingest/event", json({ event: "app_open", app: "Instagram" }, auth))).status).toBe(200);
    expect(wakes).toHaveLength(0);
    await app.request("/ingest/event", json({ event: "focus_off", focus: "Sleep" }, auth));
    expect(wakes).toHaveLength(1);
  });

  it("rate limits a runaway device", async () => {
    const ios = await newDevice("ios");
    const auth = { authorization: `Bearer ${ios}` };
    let last = 200;
    for (let i = 0; i < 65; i++) last = (await app.request("/ingest/event", json({ event: "app_open", app: "X" }, auth))).status;
    expect(last).toBe(429);
  });

  it("lets the user correct a category from the dashboard", async () => {
    const res = await app.request("/api/time/category", json({ field: "domain", value: "www.youtube.com", category: "learning" }, { cookie }));
    expect(((await res.json()) as { updated: number }).updated).toBe(1);
  });

  it("revoking a device kills its token", async () => {
    const token = await newDevice("mac");
    const list = (await (await app.request("/api/devices", { headers: { cookie } })).json()) as Array<{ id: string; name: string }>;
    await app.request(`/api/devices/${list.at(-1)!.id}`, { method: "DELETE", headers: { cookie } });
    expect((await app.request("/ingest/activity", json({ blocks: [] }, { authorization: `Bearer ${token}` }))).status).toBe(401);
  });
});
