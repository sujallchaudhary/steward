import { type DB, integrations } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigError, RuntimeConfig } from "../src/config.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { TelegramRuntime } from "../src/telegram.ts";

let db: DB;
let close: () => Promise<void>;
let store: IntegrationStore;
const SECRET = "s".repeat(40);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  store = new IntegrationStore(db, SECRET);
});
afterAll(() => close());

describe("runtime config", () => {
  it("uses defaults, then dashboard values, and lets env override (and lock) a field", async () => {
    const cfg = await RuntimeConfig.load(store, { DAILY_LLM_BUDGET_USD: "5" });
    expect(cfg.get("claude").provider).toBe("anthropic"); // default
    expect(cfg.limits().dailyBudgetUsd).toBe(5); // env
    await cfg.update("limits", { proactiveBudgetUsd: 1 });
    expect(cfg.limits().proactiveBudgetUsd).toBe(1); // dashboard
    await expect(cfg.update("limits", { dailyBudgetUsd: 3 })).rejects.toThrow(/DAILY_LLM_BUDGET_USD/);
    const view = cfg.view().limits;
    expect(view.find((f) => f.key === "dailyBudgetUsd")).toMatchObject({ source: "env", value: 5 });
    expect(view.find((f) => f.key === "proactiveBudgetUsd")).toMatchObject({ source: "dashboard", value: 1 });
  });

  it("stores secrets encrypted, never shows them, and keeps them when omitted", async () => {
    const cfg = await RuntimeConfig.load(store, {});
    await cfg.update("claude", { anthropicApiKey: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz" });
    const rows = await db.select().from(integrations);
    expect(JSON.stringify(rows)).not.toContain("sk-ant-api03");
    expect(JSON.stringify(cfg.view())).not.toContain("sk-ant-api03");
    expect(cfg.view().claude.find((f) => f.key === "anthropicApiKey")).toMatchObject({ isSet: true, value: null });
    await cfg.update("claude", { provider: "anthropic" }); // key omitted → kept
    const reloaded = await RuntimeConfig.load(store, {});
    expect(reloaded.get("claude").anthropicApiKey).toBe("sk-ant-api03-abcdefghijklmnopqrstuvwxyz");
    await reloaded.update("claude", { anthropicApiKey: "" }); // "" clears
    expect(reloaded.get("claude").anthropicApiKey).toBeUndefined();
  });

  it("validates values and cross-field rules without saving bad state", async () => {
    const cfg = await RuntimeConfig.load(store, {});
    await expect(cfg.update("claude", { anthropicApiKey: "not-a-key" })).rejects.toBeInstanceOf(ConfigError);
    await expect(cfg.update("claude", { provider: "bedrock" })).rejects.toThrow(/region/);
    expect(cfg.get("claude").provider).toBe("anthropic"); // rolled back
    await cfg.update("claude", { provider: "bedrock", awsRegion: "us-east-1" });
    expect(cfg.get("claude")).toMatchObject({ provider: "bedrock", awsRegion: "us-east-1" });
    await expect(cfg.update("claude", { awsAccessKeyId: "AKIAABCDEFGHIJKLMNOP" })).rejects.toThrow(/both/);
    await expect(cfg.update("limits", { dailyBudgetUsd: 1, proactiveBudgetUsd: 2 })).rejects.toThrow(/exceed/);
    await expect(cfg.update("telegram", { chatId: 5 })).rejects.toThrow(/can't be edited/); // only via the link flow
    await cfg.update("claude", { provider: "anthropic", awsRegion: null });
  });

  it("other providers need a model id (and a base URL for OpenAI-compatible APIs)", async () => {
    const cfg = await RuntimeConfig.load(store, {});
    await expect(cfg.update("claude", { provider: "openai" })).rejects.toThrow(/model id/);
    await expect(cfg.update("claude", { provider: "openai-compatible", model: "deepseek-chat" })).rejects.toThrow(/base URL/);
    await cfg.update("claude", { provider: "ollama", model: "llama3.3", baseUrl: "http://localhost:11434/v1" });
    expect(cfg.get("claude")).toMatchObject({ provider: "ollama", model: "llama3.3", inputPricePerM: 0 });
    expect(cfg.view().claude.find((f) => f.key === "model")?.showIf?.in).toContain("ollama");
    await cfg.update("claude", { provider: "anthropic", model: null, baseUrl: null });
  });

  it("offers transcription models per voice provider, and any other model id is accepted", async () => {
    const cfg = await RuntimeConfig.load(store, {});
    const model = cfg.view().voice.find((f) => f.key === "model")!;
    expect(model.choices?.byValue.openai?.map((o) => o.value)).toContain("gpt-4o-transcribe");
    expect(model.choices?.byValue.groq?.map((o) => o.value)).toEqual(["whisper-large-v3-turbo", "whisper-large-v3"]);
    await cfg.update("voice", { provider: "groq", model: "whisper-large-v3" });
    await cfg.update("voice", { provider: "openai-compatible", baseUrl: "http://localhost:8000/v1", model: "my-local-whisper" });
    expect(cfg.get("voice")).toMatchObject({ provider: "openai-compatible", model: "my-local-whisper" });
    await cfg.update("voice", { provider: "off", model: null, baseUrl: null });
  });

  it("notifies listeners so clients can be rebuilt live", async () => {
    const cfg = await RuntimeConfig.load(store, {});
    const seen: string[] = [];
    cfg.onChange((s) => {
      seen.push(s);
    });
    await cfg.update("embeddings", { provider: "off" });
    expect(seen).toEqual(["embeddings"]);
  });
});

describe("telegram linking", () => {
  it("links the chat with a single-use, expiring code", async () => {
    const cfg = await RuntimeConfig.load(store, {});
    const tg = new TelegramRuntime(() => {
      throw new Error("not started in tests");
    }, cfg, pino({ level: "silent" }));
    const { code } = tg.createLinkCode(1_000);
    expect(await tg.consumeLinkCode("nope", 42, 1_000)).toBe(false);
    expect(await tg.consumeLinkCode(code, 42, 1_000)).toBe(true);
    expect(cfg.get("telegram").chatId).toBe(42);
    expect(await tg.consumeLinkCode(code, 99, 1_000)).toBe(false); // single use
    const late = tg.createLinkCode(1_000).code;
    expect(await tg.consumeLinkCode(late, 99, 1_000 + 16 * 60_000)).toBe(false); // expired
    expect(tg.status()).toMatchObject({ state: "off", chatLinked: true, chatLockedByEnv: false });
  });
});
