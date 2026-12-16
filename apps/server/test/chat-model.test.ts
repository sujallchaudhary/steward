import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DB, recordTrace, traceStatsByModel, traceWeekComparison, traces, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chatModelView, evalResults } from "../src/chat-model.ts";
import { RuntimeConfig } from "../src/config.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";

let db: DB;
let close: () => Promise<void>;
let store: IntegrationStore;
const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-16T05:00:00Z");
const day = 86_400_000;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  store = new IntegrationStore(db, SECRET);
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(traces);
});

describe("chat model setting", () => {
  it("defaults to Opus with deferred tools off; the dashboard can change both", async () => {
    const cfg = await RuntimeConfig.load(store, {});
    expect(cfg.get("chat")).toEqual({ model: "claude-opus-5-5", deferTools: "off" });
    await cfg.update("chat", { model: "claude-sonnet-5-5", deferTools: "on" });
    expect(cfg.get("chat")).toEqual({ model: "claude-sonnet-5-5", deferTools: "on" });
    await expect(cfg.update("chat", { model: "not a model id!" })).rejects.toThrow(/model id/);
    await cfg.update("chat", { model: null, deferTools: null });
  });

  it("STEWARD_CHAT_MODEL overrides and locks it", async () => {
    const cfg = await RuntimeConfig.load(store, { STEWARD_CHAT_MODEL: "claude-haiku-5-5" });
    expect(cfg.get("chat").model).toBe("claude-haiku-5-5");
    await expect(cfg.update("chat", { model: "claude-sonnet-5-5" })).rejects.toThrow(/STEWARD_CHAT_MODEL/);
    const v = chatModelView(cfg, {});
    expect(v).toMatchObject({ model: "claude-haiku-5-5", modelLocked: true, applies: true, deferAvailable: true, deferTools: false });
    expect(v.tiers.map((t) => t.tier)).toEqual(["best", "balanced", "economy"]);
    expect(v.tiers.every((t) => t.eval === null && t.price !== null)).toBe(true);
  });

  it("applies only on Claude providers; tool search only on the Claude API", async () => {
    const bedrock = chatModelView(await RuntimeConfig.load(store, { STEWARD_PROVIDER: "bedrock", AWS_REGION: "us-east-1" }), {});
    expect(bedrock).toMatchObject({ applies: true, deferAvailable: false });
    const openai = chatModelView(await RuntimeConfig.load(store, { STEWARD_PROVIDER: "openai", STEWARD_MODEL: "gpt-x" }), {});
    expect(openai).toMatchObject({ applies: false, deferAvailable: false });
  });

  it("reads per-model eval pass rates from baseline.json and ignores the rest", () => {
    const dir = mkdtempSync(join(tmpdir(), "steward-evals-"));
    const file = join(dir, "baseline.json");
    expect(evalResults(file)).toEqual({});
    writeFileSync(
      file,
      JSON.stringify({
        "capture-task": true,
        _models: { "claude-sonnet-5-5": { passed: 30, total: 37, costUsd: 0.8, at: "2026-12-10T00:00:00Z" }, broken: { passed: "x" } },
      }),
    );
    const results = evalResults(file);
    expect(Object.keys(results)).toEqual(["claude-sonnet-5-5"]);
    writeFileSync(file, "{not json");
    expect(evalResults(file)).toEqual({});
  });
});

describe("usage: cost per message by model, week over week", () => {
  it("splits by model and compares the last 7 days with the 7 before", async () => {
    const t = (at: Date, model: string | null, costUsd: number, cacheReadTokens: number, cacheWriteTokens: number) =>
      recordTrace(db, { at, route: "chat", model, costUsd, cacheReadTokens, cacheWriteTokens });
    await t(new Date(NOW.getTime() - 10 * day), "claude-opus-5-5", 0.06, 1000, 1000);
    await t(new Date(NOW.getTime() - 9 * day), "claude-opus-5-5", 0.04, 3000, 1000);
    await t(new Date(NOW.getTime() - 2 * day), "claude-sonnet-5-5", 0.02, 8000, 2000);
    await t(new Date(NOW.getTime() - 1 * day), "claude-sonnet-5-5", 0.01, 9000, 1000);
    await t(new Date(NOW.getTime() - 1 * day), null, 0, 0, 0); // blocked by a guardrail: no model, not counted

    const byModel = await traceStatsByModel(db, new Date(NOW.getTime() - 14 * day), "Asia/Kolkata");
    expect(byModel.map((r) => r.model)).toEqual(["claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-5-5"]);

    const { current, previous } = await traceWeekComparison(db, NOW);
    expect(current.turns).toBe(2);
    expect(current.costPerTurn).toBeCloseTo(0.015, 6);
    expect(current.cacheWriteShare).toBeCloseTo(3000 / 20000, 6);
    expect(previous.turns).toBe(2);
    expect(previous.costPerTurn).toBeCloseTo(0.05, 6);
    expect(previous.cacheWriteShare).toBeCloseTo(2000 / 6000, 6);

    const empty = await traceWeekComparison(db, new Date(NOW.getTime() + 60 * day));
    expect(empty.current).toMatchObject({ turns: 0, costPerTurn: null, cacheWriteShare: null });
  });

  it("GET /api/traces/stats returns byModel and compare; GET /api/config/chat-model the picker", async () => {
    const config = await RuntimeConfig.load(store, {});
    const app = createHttpApp({
      db,
      env: { APP_SECRET: SECRET, PUBLIC_URL: "https://steward.example.com" },
      config,
      store,
      google: { clientId: undefined, clientSecret: undefined, publicUrl: "https://steward.example.com" },
      log: pino({ level: "silent" }),
      now: () => NOW,
    });
    const link = await createLoginLink(db, "https://steward.example.com", NOW);
    const cookie = ((await app.request(link.replace("https://steward.example.com", ""))).headers.get("set-cookie") ?? "").split(";")[0]!;
    await recordTrace(db, { at: new Date(NOW.getTime() - day), route: "chat", model: "claude-haiku-5-5", costUsd: 0.001 });

    const stats = (await (await app.request("/api/traces/stats?days=14", { headers: { cookie } })).json()) as {
      byModel: Array<{ model: string; turns: number }>;
      compare: { current: { turns: number }; previous: { turns: number } };
    };
    expect(stats.byModel).toEqual([expect.objectContaining({ model: "claude-haiku-5-5", turns: 1 })]);
    expect(stats.compare.current.turns).toBe(1);
    expect(stats.compare.previous.turns).toBe(0);

    const view = (await (await app.request("/api/config/chat-model", { headers: { cookie } })).json()) as { model: string; tiers: unknown[] };
    expect(view.model).toBe("claude-opus-5-5");
    expect(view.tiers).toHaveLength(3);
  });
});
