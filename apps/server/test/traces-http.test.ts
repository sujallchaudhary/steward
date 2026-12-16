import { type DB, appendMessage, recordTrace, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Problem } from "../src/alerts.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";

let db: DB;
let close: () => Promise<void>;
const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-16T05:00:00Z");
let app: ReturnType<typeof createHttpApp>;
let cookie: string;
const problems: Array<Problem & { dismissed?: boolean }> = [
  { key: "job:calendar-sync", kind: "job", title: "Calendar sync keeps failing", detail: "boom", since: NOW.toISOString(), notified: true },
];

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  app = createHttpApp({
    db,
    env: { APP_SECRET: SECRET, PUBLIC_URL: "https://steward.example.com" },
    store: new IntegrationStore(db, SECRET),
    google: { clientId: undefined, clientSecret: undefined, publicUrl: "https://steward.example.com" },
    log: pino({ level: "silent" }),
    now: () => NOW,
    alerts: {
      active: () => problems.filter((p) => !p.dismissed),
      dismiss: (key) => {
        const p = problems.find((x) => x.key === key);
        if (p) p.dismissed = true;
        return Boolean(p);
      },
    },
  });
  const link = await createLoginLink(db, "https://steward.example.com", NOW);
  const res = await app.request(link.replace("https://steward.example.com", ""));
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
});
afterAll(() => close());

const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });

describe("feedback on replies", () => {
  it("messages carry their trace; 👍/👎 with a note is stored on the trace and can be cleared", async () => {
    const u = await appendMessage(db, "user", "plan my day", undefined, NOW);
    const a = await appendMessage(db, "assistant", "Here's your day…", undefined, NOW);
    const t = await recordTrace(db, { at: NOW, route: "chat", channel: "dashboard", userMessageId: u.id, assistantMessageId: a.id, tools: [{ name: "get_day", ok: true }], costUsd: 0.04 });

    const list = (await (await app.request("/api/messages", { headers: { cookie } })).json()) as Array<{ id: number; traceId?: string; feedback?: string | null }>;
    expect(list.find((m) => m.id === a.id)).toMatchObject({ traceId: t.id, feedback: null });
    expect(list.find((m) => m.id === u.id)?.traceId).toBeUndefined();

    const down = await post(`/api/traces/${t.id}/feedback`, { feedback: "down", note: "too long" });
    expect(down.status).toBe(200);
    expect(await down.json()).toEqual({ id: t.id, feedback: "down", feedbackNote: "too long" });

    const traces = (await (await app.request("/api/traces", { headers: { cookie } })).json()) as Array<{ id: string; feedback: string; feedbackNote: string }>;
    expect(traces[0]).toMatchObject({ id: t.id, feedback: "down", feedbackNote: "too long" });

    const stats = (await (await app.request("/api/traces/stats?days=14", { headers: { cookie } })).json()) as { rows: Array<{ day: string; turns: number; thumbsDown: number; costPerTurn: number }> };
    expect(stats.rows).toEqual([expect.objectContaining({ day: "2026-12-16", turns: 1, thumbsDown: 1 })]);
    expect(stats.rows[0]!.costPerTurn).toBeCloseTo(0.04, 6);

    expect(await (await post(`/api/traces/${t.id.slice(0, 8)}/feedback`, { feedback: null })).json()).toEqual({ id: t.id, feedback: null, feedbackNote: null });
  });

  it("rejects bad ratings and unknown traces", async () => {
    expect((await post("/api/traces/12345678/feedback", { feedback: "meh" })).status).toBe(400);
    expect((await post("/api/traces/abcdef12/feedback", { feedback: "up" })).status).toBe(404);
  });

  it("needs a session", async () => {
    expect((await app.request("/api/traces/abcdef12/feedback", { method: "POST", body: "{}" })).status).toBe(401);
  });
});

describe("alerts banner API", () => {
  it("lists active problems and dismisses one", async () => {
    expect(((await (await app.request("/api/alerts", { headers: { cookie } })).json()) as Problem[]).map((p) => p.key)).toEqual(["job:calendar-sync"]);
    expect((await post(`/api/alerts/${encodeURIComponent("job:calendar-sync")}/dismiss`, {})).status).toBe(200);
    expect(await (await app.request("/api/alerts", { headers: { cookie } })).json()).toEqual([]);
    expect((await post("/api/alerts/nope/dismiss", {})).status).toBe(404);
  });
});
