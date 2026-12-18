import { type DB, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RuntimeConfig } from "../src/config.ts";
import { type SystemControl, type SystemStatus, createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { computeSetupStatus } from "../src/setup.ts";

const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-19T09:00:00Z");
const URL = "https://steward.example.com";
let db: DB;
let close: () => Promise<void>;
let app: ReturnType<typeof createHttpApp>;
let cookie: string;

/** What the dashboard's connectors would report; tests flip these. */
const live: SystemStatus = {
  claude: { label: "Claude API", ready: false, error: "Add a Claude API key", research: false },
  embeddings: { model: null },
  telegram: { state: "off", chatLinked: false, chatLockedByEnv: false },
  whatsapp: { state: "off" },
};

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  const store = new IntegrationStore(db, SECRET);
  app = createHttpApp({
    db,
    env: { APP_SECRET: SECRET, PUBLIC_URL: URL },
    config: await RuntimeConfig.load(store, {}),
    system: { status: () => live } as unknown as SystemControl,
    store,
    google: { clientId: "", clientSecret: "", publicUrl: URL },
    log: pino({ level: "silent" }),
    now: () => NOW,
  });
  const link = await createLoginLink(db, URL, NOW);
  const res = await app.request(link.replace(URL, ""));
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
});
afterAll(() => close());

type Status = ReturnType<typeof computeSetupStatus>;
const get = async () => (await (await app.request("/api/setup", { headers: { cookie } })).json()) as Status;
const done = (s: Status) => Object.fromEntries(s.steps.map((x) => [x.id, x.done]));

describe("GET /api/setup", () => {
  it("needs a session", async () => {
    expect((await app.request("/api/setup")).status).toBe(401);
  });

  it("a fresh install has nothing done", async () => {
    const s = await get();
    expect(done(s)).toEqual({ profile: false, ai: false, chat: false });
    expect(s.complete).toBe(false);
    expect(s.finished).toBe(false);
    expect(s.displayName).toBeNull();
    expect(s.extras.map((e) => e.id)).toEqual(["google", "voice", "exa"]);
    expect(s.extras.every((e) => !e.done)).toBe(true);
  });

  it("follows the profile and the connectors", async () => {
    await updateProfile(db, { timezone: "Europe/Berlin", settings: { displayName: "  Ada  " } });
    live.claude = { label: "Claude API", ready: true, research: true };
    let s = await get();
    expect(done(s)).toEqual({ profile: true, ai: true, chat: false });
    expect(s.displayName).toBe("Ada");
    expect(s.timezone).toBe("Europe/Berlin");

    // A running bot isn't enough: the chat must be linked.
    live.telegram = { state: "running", chatLinked: false, chatLockedByEnv: false };
    expect(done(await get()).chat).toBe(false);
    live.telegram = { state: "off", chatLinked: false, chatLockedByEnv: false };
    live.whatsapp = { state: "open", linkedNumber: "447700900123" };
    s = await get();
    expect(done(s).chat).toBe(true);
    expect(s.complete).toBe(true);
  });

  it("finish is remembered", async () => {
    const res = await app.request("/api/setup/finish", { method: "POST", headers: { cookie } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Status).finished).toBe(true);
    expect((await get()).finished).toBe(true);
  });
});

describe("computeSetupStatus", () => {
  it("treats a Telegram link as a chat app and extras as optional", () => {
    const s = computeSetupStatus({ timezone: "UTC", settings: { displayName: "Ada" } }, [
      { id: "claude", status: "connected" },
      { id: "telegram", status: "connected" },
      { id: "google", status: "connected" },
      { id: "voice", status: "needs_setup" },
    ]);
    expect(s.complete).toBe(true);
    expect(s.extras).toEqual([
      { id: "google", done: true },
      { id: "voice", done: false },
      { id: "exa", done: false },
    ]);
  });

  it("an empty name doesn't count", () => {
    expect(computeSetupStatus({ timezone: "UTC", settings: { displayName: "   " } }, []).steps[0]).toEqual({ id: "profile", done: false });
  });
});
