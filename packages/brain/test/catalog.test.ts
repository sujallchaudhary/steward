import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { type DB, llmUsage } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ChainDecider,
  type ClaudeClient,
  ModelDecider,
  PROVIDER_DEFS,
  UNKNOWN_PRICE,
  aiCostUsd,
  catalogModels,
  catalogPrice,
  catalogProviders,
  catalogSource,
  createClaudeClient,
  createDecider,
  estimateCostUsd,
  findCatalogModel,
  keyHint,
  priceFor,
  providerOf,
  routeModel,
  ROUTES,
} from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

describe("bundled model catalog", () => {
  it("loads every provider with models and prices from pi-ai", () => {
    expect(catalogSource()).toMatch(/^@earendil-works\/pi-ai@\d+\.\d+\.\d+$/);
    const providers = catalogProviders();
    expect(providers.map((p) => p.id)).toEqual(PROVIDER_DEFS.map((p) => p.id));
    for (const id of ["anthropic", "openai", "google", "openrouter", "bedrock", "groq", "deepseek", "mistral", "xai", "together", "fireworks", "cerebras", "moonshot", "zai", "minimax", "nvidia", "huggingface", "vercel", "azure", "vertex", "ollama", "openai-compatible"]) {
      expect(providers.some((p) => p.id === id), id).toBe(true);
    }
    const opus = findCatalogModel("anthropic", "claude-opus-5-5");
    expect(opus).toMatchObject({ name: "Claude Opus 5.5", input: ["text", "image"], price: { input: 4, output: 20, cacheRead: 0.2 } });
    // Only chat models: no image generation, embeddings or audio.
    for (const p of providers) for (const m of p.models) expect(m.id, `${p.id} ${m.id}`).not.toMatch(/embed|whisper|tts|:batch$/i);
    // Bedrock carries every chat model (Claude on the Claude SDK, the rest through Converse).
    expect(catalogModels("bedrock").some((m) => m.id === "openai.gpt-oss-120b-1:0")).toBe(true);
  });

  it("every provider's recommended main and fast models exist in its catalog (account-only providers have none)", () => {
    for (const p of catalogProviders()) {
      // ChatGPT's models come only from the signed-in account's live list (defaults picked from it).
      if (p.id === "ollama" || p.id === "openai-compatible" || p.id === "chatgpt") {
        expect(p.recommended).toBeNull();
        expect(p.models).toEqual([]);
        continue;
      }
      expect(p.recommended, p.id).not.toBeNull();
      const ids = p.models.map((m) => m.id);
      expect(ids, `${p.id} main`).toContain(p.recommended!.main);
      expect(ids, `${p.id} fast`).toContain(p.recommended!.fast);
      // Recommended first, tagged.
      expect(p.models[0]).toMatchObject({ id: p.recommended!.main, recommended: "main" });
    }
  });

  it("marks free models and finds Bedrock models with or without a region prefix", () => {
    expect(catalogModels("google").find((m) => m.id === "gemma-4-31b-it")?.free).toBe(true);
    expect(findCatalogModel("bedrock", "claude-opus-5-5")?.id).toBe("anthropic.claude-opus-5-5");
    expect(findCatalogModel("bedrock", "global.anthropic.claude-opus-5-5")?.id).toBe("global.anthropic.claude-opus-5-5");
  });
});

describe("key format hints", () => {
  it("spots a key that belongs to another provider, by format only", () => {
    expect(keyHint("openai", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz")).toEqual({ matches: false, likelyProvider: "anthropic" });
    expect(keyHint("anthropic", "sk-or-v1-abcdefghijklmnopqrstuvwxyz")).toEqual({ matches: false, likelyProvider: "openrouter" });
    expect(keyHint("deepseek", "gsk_abcdefghijklmnopqrstuvwxyz")).toEqual({ matches: false, likelyProvider: "groq" });
    expect(keyHint("groq", "gsk_abcdefghijklmnopqrstuvwxyz")).toEqual({ matches: true });
    expect(keyHint("anthropic", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz")).toEqual({ matches: true });
    // A generic sk- key can't be told apart (DeepSeek, Moonshot, old OpenAI keys).
    expect(keyHint("deepseek", "sk-abcdefghijklmnopqrstuvwxyz0123")).toEqual({ matches: true });
    // Google AI Studio keys also work on Vertex AI.
    expect(keyHint("vertex", "AIzaSyA-abcdefghijklmnopqrstuvwxyz012")).toEqual({ matches: true });
    // Wrong shape for a provider with a distinctive format, claimed by nobody else.
    expect(keyHint("anthropic", "hello-world-key-123456").matches).toBe(false);
  });
});

describe("pricing any catalog model", () => {
  it("non-Claude clients carry catalog prices per tier and cost calls with them", () => {
    const c = createClaudeClient({ kind: "groq", apiKey: "gsk_test", model: "openai/gpt-oss-120b", fastModel: "openai/gpt-oss-20b" });
    const main = catalogPrice("groq", "openai/gpt-oss-120b")!;
    const fast = catalogPrice("groq", "openai/gpt-oss-20b")!;
    expect(main.input).toBeGreaterThan(0);
    expect(c.ai!.prices).toEqual({ main, fast });
    expect(aiCostUsd(c.ai!, "main", { input: 1_000_000, output: 1_000_000 })).toBeCloseTo(main.input + main.output, 6);
    expect(aiCostUsd(c.ai!, "fast", { input: 2_000_000, output: 0 })).toBeCloseTo(2 * fast.input, 6);
    // Cached input is billed at the cache-read rate.
    expect(aiCostUsd(c.ai!, "main", { input: 1_000_000, output: 0, cacheRead: 1_000_000 })).toBeCloseTo(main.cacheRead ?? main.input, 6);
    expect(estimateCostUsd("openai/gpt-oss-120b", { input_tokens: 1_000_000, output_tokens: 0 }, "groq")).toBeCloseTo(main.input, 6);
    expect(providerOf(c)).toMatchObject({ kind: "groq", label: "Groq · openai/gpt-oss-120b" });
  });

  it("unknown hosted models are priced conservatively; local ones are free unless priced", () => {
    const hosted = createClaudeClient({ kind: "openrouter", apiKey: "sk-or-x", model: "someone/new-model" });
    expect(hosted.ai!.prices.main).toBeNull();
    expect(aiCostUsd(hosted.ai!, "main", { input: 1_000_000, output: 0 })).toBeCloseTo(UNKNOWN_PRICE.input, 6);
    const local = createClaudeClient({ kind: "ollama", model: "llama3.3" });
    expect(aiCostUsd(local.ai!, "main", { input: 1_000_000, output: 1_000_000 })).toBe(0);
    const priced = createClaudeClient({ kind: "openai-compatible", baseUrl: "http://vllm:8000/v1", model: "mine", customPrice: { input: 1, output: 2 } });
    expect(aiCostUsd(priced.ai!, "main", { input: 1_000_000, output: 1_000_000 })).toBeCloseTo(3, 6);
    // Account prices (OpenRouter's list) win over the catalog.
    const listed = createClaudeClient({ kind: "openrouter", apiKey: "sk-or-x", model: "someone/new-model", prices: { main: { input: 0.5, output: 1 } } });
    expect(listed.ai!.prices.main).toEqual({ input: 0.5, output: 1 });
  });

  it("Claude prices are unchanged (Opus, Haiku, 1 h cache writes at 2×) and Bedrock uses its platform price", () => {
    expect(estimateCostUsd("claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 })).toBeCloseTo(24, 6);
    expect(estimateCostUsd("claude-haiku-5-5", { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 1_000_000 })).toBeCloseTo(0.11, 6);
    expect(estimateCostUsd("claude-opus-5-5", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000 } })).toBeCloseTo(8, 6);
    expect(estimateCostUsd("claude-opus-5-5", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 })).toBeCloseTo(5, 6);
    expect(estimateCostUsd("global.anthropic.claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 0 }, "bedrock")).toBeCloseTo(4, 6);
    expect(estimateCostUsd("unknown-model", { input_tokens: 1_000_000, output_tokens: 0 })).toBeCloseTo(4, 6);
    expect(priceFor("us.anthropic.claude-sonnet-5-5")).toMatchObject({ input: 2, output: 10 });
  });

  it("Claude clients route fast-tier calls to the selected fast model", () => {
    const c = createClaudeClient({ kind: "anthropic", anthropicApiKey: "sk-ant-x", model: "claude-sonnet-5-5", fastModel: "claude-haiku-5-5" });
    expect(c.claudeModels).toEqual({ main: "claude-sonnet-5-5", fast: "claude-haiku-5-5" });
    expect(routeModel(c, ROUTES.classify)).toBe("claude-haiku-5-5");
    expect(routeModel(c, ROUTES.plan)).toBe(ROUTES.plan.model);
  });
});

// ---------- decision model ----------
const result = (text: string): LanguageModelV4GenerateResult => ({
  content: [{ type: "text", text }],
  finishReason: { unified: "stop", raw: "stop" },
  usage: { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
  warnings: [],
});
function mockAi(model: MockLanguageModelV4, id = "decider-model"): ClaudeClient {
  return {
    beta: {
      get messages(): never {
        throw new Error("no Claude here");
      },
    },
    provider: { kind: "groq", label: "Groq", webSearch: false, serverFallbacks: false },
    ai: { model: () => model, modelIds: { main: id, fast: id }, prices: { main: { input: 0.1, output: 0.2 }, fast: { input: 0.1, output: 0.2 } } },
  };
}

describe("decision model (universal)", () => {
  it("picks the source: auto = Nace when keyed else the fast model; model = any connection's model", () => {
    const active = { db, client: mockAi(new MockLanguageModelV4()) };
    const chosen = { db, client: mockAi(new MockLanguageModelV4()) };
    expect(createDecider(active).name).toBe("fast-model");
    expect(createDecider(active, { naceApiKey: "nace_sk_12345678" }).name).toBe("nace→fast-model");
    expect(createDecider(active, { source: "nace" }).name).toBe("fast-model"); // no key: falls back
    expect(createDecider(active, { source: "model", naceApiKey: "nace_sk_12345678", model: { deps: chosen, name: "groq:llama" } }).name).toBe("groq:llama→fast-model");
    expect(createDecider(active, { source: "model", model: { deps: active, name: "same" } }).name).toBe("same");
  });

  it("a model decider returns the structured probability and records the usage", async () => {
    const model = new MockLanguageModelV4({ doGenerate: async () => result(JSON.stringify({ probability: 0.8 })) });
    const d = createDecider({ db, client: mockAi(new MockLanguageModelV4()) }, { source: "model", model: { deps: { db, client: mockAi(model) }, name: "groq:x" } });
    expect(await d.yes("Send this nudge now?", { kind: "due_soon", minutes: 30, hour: 14 })).toBe(0.8);
    expect(model.doGenerateCalls).toHaveLength(1);
    const rows = await db.select().from(llmUsage);
    expect(rows.at(-1)).toMatchObject({ route: "decide", model: "decider-model" });
  });

  it("assertNoFreeText guards the model path: nothing is sent, and the chain doesn't fall through", async () => {
    const model = new MockLanguageModelV4({ doGenerate: async () => result(JSON.stringify({ probability: 0.9 })) });
    const free = { title: "Call mom about the surgery results" };
    await expect(new ModelDecider({ db, client: mockAi(model) }).yes("Worth it?", free)).rejects.toThrow(/free text/);
    const errors: string[] = [];
    const chain = new ChainDecider([new ModelDecider({ db, client: mockAi(model) }, "a"), new ModelDecider({ db, client: mockAi(model) }, "b")], 0.25, (n) => errors.push(n));
    expect(await chain.yes("Worth it?", free)).toBe(0.25);
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(errors).toEqual(["a→b"]);
  });

  it("falls back to the next decider, then to the conservative default", async () => {
    const broken = new MockLanguageModelV4({ doGenerate: async () => Promise.reject(new Error("down")) });
    const fine = new MockLanguageModelV4({ doGenerate: async () => result(JSON.stringify({ probability: 0.3 })) });
    const d = createDecider({ db, client: mockAi(fine) }, { source: "model", model: { deps: { db, client: mockAi(broken) }, name: "broken" } });
    expect(await d.yes("q?", { n: 1 })).toBe(0.3);
    const none = createDecider({ db, client: mockAi(broken) });
    expect(await none.yes("q?", { n: 1 })).toBe(0.5);
  });
});
