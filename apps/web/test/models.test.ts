import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogModel, ModelConnection, ProviderEntry } from "../src/lib/api.ts";
import {
  article,
  blendedPrice,
  debounce,
  defaultModels,
  formatContext,
  formatPrice,
  groupModels,
  keyHintRequest,
  matchesQuery,
  perM,
  priceSentence,
  providerChips,
  providerSections,
  sortModels,
} from "../src/lib/models.ts";

const model = (id: string, input: number | null, output: number | null, o: Partial<CatalogModel> = {}): CatalogModel => ({
  id,
  name: id.toUpperCase(),
  input: ["text"],
  reasoning: false,
  contextWindow: 128_000,
  maxOutput: null,
  price: input === null || output === null ? null : { input, output },
  ...o,
});
const conn = (id: string, provider: string, models: CatalogModel[], o: Partial<ModelConnection> = {}): ModelConnection => ({
  id,
  provider,
  label: provider,
  status: "ok",
  models,
  modelsSource: "account",
  fields: {},
  hasKey: true,
  lockedByEnv: false,
  ...o,
});
const provider = (id: string, o: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id,
  label: id[0]!.toUpperCase() + id.slice(1),
  group: "popular",
  blurb: "",
  fields: [{ key: "apiKey", label: "API key", type: "secret", required: true }],
  accountModels: true,
  recommended: null,
  models: [],
  features: { caching: false, webSearch: false, vision: false },
  ...o,
});

describe("price formatting", () => {
  it("formats per-1M figures", () => {
    expect(perM(4)).toBe("$4");
    expect(perM(2.5)).toBe("$2.50");
    expect(perM(0.1)).toBe("$0.10");
    expect(perM(0.075)).toBe("$0.075");
    expect(perM(0.05)).toBe("$0.05");
    expect(perM(0.035)).toBe("$0.035");
    expect(perM(0)).toBe("$0");
  });
  it("shows Free, Unknown or in / out", () => {
    expect(formatPrice({ input: 4, output: 20 })).toBe("$4 / $20");
    expect(formatPrice({ input: 0.1, output: 0.5 })).toBe("$0.10 / $0.50");
    expect(formatPrice({ input: 0, output: 0 })).toBe("Free");
    expect(formatPrice(null, true)).toBe("Free");
    expect(formatPrice(null)).toBe("Unknown");
    expect(priceSentence({ input: 2, output: 10 })).toBe("$2 / $10 per 1M tokens");
    expect(priceSentence(null)).toBe("Price unknown");
  });
  it("formats context windows", () => {
    expect(formatContext(200_000)).toBe("200K");
    expect(formatContext(131_072)).toBe("128K");
    expect(formatContext(1_048_576)).toBe("1M");
    expect(formatContext(2_000_000)).toBe("2M");
    expect(formatContext(null)).toBeNull();
    expect(formatContext(0)).toBeNull();
  });
  it("picks a/an", () => {
    expect(article("OpenRouter")).toBe("an");
    expect(article("Groq")).toBe("a");
  });
});

describe("sorting", () => {
  const ms = [model("big", 10, 50), model("mid", 1, 4, { recommended: "main" }), model("tiny", 0.05, 0.1), model("local", null, null), model("fast", 0.3, 1, { recommended: "fast" }), model("gift", 0, 0, { free: true })];
  it("recommended mode: main, then fast, then catalog order", () => {
    expect(sortModels(ms).map((m) => m.id)).toEqual(["mid", "fast", "big", "tiny", "local", "gift"]);
  });
  it("cheap mode: recommended fast, then cheapest first, unknown prices last", () => {
    expect(sortModels(ms, "cheap").map((m) => m.id)).toEqual(["fast", "gift", "tiny", "mid", "big", "local"]);
  });
  it("blends 3:1 input to output", () => {
    expect(blendedPrice(model("x", 1, 5))).toBe(2);
    expect(blendedPrice(model("x", null, null))).toBe(Number.POSITIVE_INFINITY);
  });
  it("doesn't mutate the input", () => {
    const copy = ms.map((m) => m.id);
    sortModels(ms, "cheap");
    expect(ms.map((m) => m.id)).toEqual(copy);
  });
});

describe("search and grouping", () => {
  const providers = [provider("anthropic", { label: "Anthropic (Claude)" }), provider("openrouter", { label: "OpenRouter" }), provider("google", { label: "Google Gemini" })];
  const anthropic = conn("a", "anthropic", [model("claude-haiku-5-5", 0.1, 0.5, { name: "Claude Haiku 5.5", recommended: "fast" }), model("claude-opus-5-5", 4, 20, { name: "Claude Opus 5.5", recommended: "main" })]);
  const router = conn("r", "openrouter", [model("anthropic/claude-opus-5-5", 4, 20, { name: "Claude Opus 5.5" }), model("google/gemini-3.8-flash", 0.3, 2.5, { name: "Gemini 3.8 Flash" })], { label: "OpenRouter (work)" });
  const broken = conn("g", "google", [model("gemini-3.8-flash", 0.3, 2.5, { name: "Gemini 3.8 Flash" })], { status: "error" });
  const all = [broken, router, anthropic];

  it("matches every word against name, id, provider and connection", () => {
    const m = model("openai/gpt-6.1-sol", 2, 12, { name: "GPT-6.1 Sol" });
    expect(matchesQuery(m, "OpenRouter work", "sol")).toBe(true);
    expect(matchesQuery(m, "OpenRouter work", "gpt work")).toBe(true);
    expect(matchesQuery(m, "OpenRouter work", "gpt home")).toBe(false);
    expect(matchesQuery(m, "", "  ")).toBe(true);
  });

  it("puts the selected connection first, then working ones, then those needing attention", () => {
    const groups = groupModels(all, providers, { selection: { connectionId: "a", model: "claude-opus-5-5", fastModel: "claude-haiku-5-5" } });
    expect(groups.map((g) => g.connection.id)).toEqual(["a", "r", "g"]);
    expect(groups[0]!.selected).toBe(true);
    expect(groups[0]!.models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-haiku-5-5"]);
    expect(groups[0]!.providerLabel).toBe("Anthropic (Claude)");
  });

  it("filters by search, provider and connection, dropping empty groups", () => {
    expect(groupModels(all, providers, { query: "flash" }).map((g) => g.connection.id)).toEqual(["r", "g"]);
    expect(groupModels(all, providers, { query: "work opus" }).map((g) => [g.connection.id, g.models.length])).toEqual([["r", 1]]);
    expect(groupModels(all, providers, { query: "claude", provider: "anthropic" }).map((g) => g.connection.id)).toEqual(["a"]);
    expect(groupModels(all, providers, { provider: "all", connectionId: "g" }).map((g) => g.connection.id)).toEqual(["g"]);
    expect(groupModels(all, providers, { query: "nothing-like-this" })).toEqual([]);
  });

  it("builds provider chips with model counts", () => {
    const extra = conn("r2", "openrouter", [model("x", 1, 1)]);
    expect(providerChips([...all, extra], providers)).toEqual([
      { id: "google", label: "Google Gemini", count: 1 },
      { id: "openrouter", label: "OpenRouter", count: 3 },
      { id: "anthropic", label: "Anthropic (Claude)", count: 2 },
    ]);
  });

  it("starts on the provider's recommendation when listed, else a sensible default", () => {
    expect(defaultModels(anthropic, provider("anthropic", { recommended: { main: "claude-opus-5-5", fast: "claude-haiku-5-5" } }))).toEqual({ main: "claude-opus-5-5", fast: "claude-haiku-5-5" });
    // Recommendation not on this account: fall back to the first supported model and the cheapest.
    expect(defaultModels(router, provider("openrouter", { recommended: { main: "openai/gpt-6.1-sol", fast: "nope" } }))).toEqual({ main: "anthropic/claude-opus-5-5", fast: "google/gemini-3.8-flash" });
    expect(defaultModels(conn("e", "ollama", []), undefined)).toBeNull();
  });
});

describe("provider list", () => {
  const ps = [provider("anthropic", { blurb: "Claude" }), provider("groq", { group: "more", blurb: "fast open models" }), provider("ollama", { group: "local", blurb: "your computer" })];
  it("groups popular, more, local", () => {
    expect(providerSections(ps).map((s) => [s.id, s.items.map((p) => p.id)])).toEqual([
      ["popular", ["anthropic"]],
      ["more", ["groq"]],
      ["local", ["ollama"]],
    ]);
  });
  it("searches label, id and blurb", () => {
    expect(providerSections(ps, "open models").map((s) => s.id)).toEqual(["more"]);
    expect(providerSections(ps, "zzz")).toEqual([]);
  });
});

describe("key hints", () => {
  it("asks only for a long enough key on a provider with a key field", () => {
    const p = provider("openai");
    expect(keyHintRequest(p, " sk-proj-abcdef ")).toEqual({ provider: "openai", apiKey: "sk-proj-abcdef" });
    expect(keyHintRequest(p, "sk-1")).toBeNull();
    expect(keyHintRequest(undefined, "sk-proj-abcdef")).toBeNull();
    expect(keyHintRequest(provider("ollama", { fields: [{ key: "baseUrl", label: "URL", type: "url", required: true }] }), "http://localhost:11434")).toBeNull();
  });

  describe("debounce", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());
    it("fires once with the latest value after typing pauses", () => {
      const fn = vi.fn();
      const d = debounce(fn, 400);
      d("s");
      vi.advanceTimersByTime(200);
      d("sk");
      vi.advanceTimersByTime(200);
      d("sk-or");
      expect(fn).not.toHaveBeenCalled();
      vi.advanceTimersByTime(400);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn).toHaveBeenCalledWith("sk-or");
    });
    it("cancel drops a pending call", () => {
      const fn = vi.fn();
      const d = debounce(fn, 400);
      d("x");
      d.cancel();
      vi.advanceTimersByTime(1000);
      expect(fn).not.toHaveBeenCalled();
    });
  });
});
