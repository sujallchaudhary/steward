import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { type DB, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CHAT_TIERS,
  CORE_TOOLS,
  type ClaudeClient,
  TOOL_SEARCH,
  buildTools,
  chatRoute,
  chatThinking,
  chatTools,
  estimateCostUsd,
  extrasFor,
  priceFor,
  respond,
} from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

const bedrockInfo = { kind: "bedrock" as const, label: "Amazon Bedrock (us-east-1)", webSearch: false, serverFallbacks: false };

/** A Claude client that records the tool runner params and replies "ok". */
function capture(provider?: ClaudeClient["provider"]) {
  const seen: Array<Record<string, unknown>> = [];
  const client: ClaudeClient = {
    ...(provider && { provider }),
    beta: {
      messages: {
        toolRunner: (p: Record<string, unknown>) => {
          seen.push(p);
          return (async function* () {
            yield { model: String(p.model), content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } };
          })();
        },
      },
    } as unknown as ClaudeClient["beta"],
  };
  return { client, seen };
}

/** What the API receives for a tool: its definition without functions (JSON drops them). */
const wire = (tools: unknown) => JSON.stringify(tools, (k, v) => (k === "zodSchema" ? undefined : v));
type SentTool = { name: string; type?: string; defer_loading?: boolean };
const sentTools = (p: Record<string, unknown>) => p.tools as SentTool[];

describe("chat model tiers", () => {
  it("lists Opus, Sonnet and Haiku 5.5 with list prices", () => {
    expect(CHAT_TIERS.map((t) => t.model)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
    expect(priceFor("claude-opus-5-5")).toEqual({ input: 4, output: 20, cacheRead: 0.2 });
    expect(priceFor("claude-sonnet-5-5")).toEqual({ input: 2, output: 10, cacheRead: 0.1 });
    expect(priceFor("anthropic.claude-haiku-5-5")).toEqual({ input: 0.1, output: 0.5, cacheRead: 0.01 });
    expect(priceFor("gpt-x")).toBeNull();
    expect(estimateCostUsd("claude-sonnet-5-5", { input_tokens: 1_000_000, output_tokens: 0 })).toBeCloseTo(2);
  });

  it("chatRoute keeps the chat effort and limits and swaps only the model", () => {
    expect(chatRoute(undefined)).toEqual(chatRoute(""));
    expect(chatRoute(" claude-haiku-5-5 ")).toMatchObject({ model: "claude-haiku-5-5", effort: chatRoute().effort, maxTokens: chatRoute().maxTokens });
  });

  it("leaves server-side fallbacks off for Haiku 5.5 only", () => {
    const api = { beta: {} as ClaudeClient["beta"] };
    expect(extrasFor(api, "claude-haiku-5-5")).toEqual({});
    expect(extrasFor(api, "claude-sonnet-5-5")).toMatchObject({ fallbacks: "default" });
    expect(extrasFor(api)).toMatchObject({ fallbacks: "default" });
  });

  it("the agent sends the chosen model per turn, mapped for Bedrock, with summarized adaptive thinking and no tool_choice", async () => {
    const a = capture();
    await respond({ db, client: a.client, chatModel: "claude-sonnet-5-5" }, "hi");
    await respond({ db, client: a.client, chatModel: "claude-haiku-5-5" }, "hi again");
    expect(a.seen[0]).toMatchObject({ model: "claude-sonnet-5-5", fallbacks: "default" });
    expect(a.seen[1]!.model).toBe("claude-haiku-5-5");
    expect(a.seen[1]).not.toHaveProperty("fallbacks");
    for (const p of a.seen) {
      // Adaptive thinking with a readable summary for the dashboard, on every turn (a change would cost the messages cache).
      expect(p.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(p).not.toHaveProperty("tool_choice");
      expect(p.output_config).toEqual({ effort: "low" });
    }
    const b = capture(bedrockInfo);
    await respond({ db, client: b.client, chatModel: "claude-sonnet-5-5" }, "hi");
    expect(b.seen[0]!.model).toBe("anthropic.claude-sonnet-5-5");
    expect(b.seen[0]!.thinking).toEqual({ type: "adaptive", display: "summarized" });
  });

  it("sends adaptive thinking only to models that take it", () => {
    for (const m of ["claude-opus-5-5", "anthropic.claude-haiku-5-5", "us.anthropic.claude-sonnet-4-6", "claude-fable-5-2", "claude-opus-4-7"]) {
      expect(chatThinking(m), m).toEqual({ type: "adaptive", display: "summarized" });
    }
    for (const m of ["claude-haiku-4-5", "claude-sonnet-4-5-20250929", "claude-opus-4-20250514", "claude-3-5-sonnet-20241022", "gpt-x"]) {
      expect(chatThinking(m), m).toBeUndefined();
    }
  });
});

describe("deferred tools (tool search)", () => {
  const ctx = () => ({ db, now: () => new Date("2026-12-16T10:00:00Z") });

  it("every core tool exists and the core set stays small", () => {
    const names = new Set(buildTools(ctx()).map((t) => t.name));
    for (const n of CORE_TOOLS) expect(names, n).toContain(n);
    expect(CORE_TOOLS.size).toBeLessThanOrEqual(32); // 30 + start_task and create_schedule (how chat requests become background work)
    expect(names.size).toBeGreaterThan(CORE_TOOLS.size + 10);
  });

  it("off: the list is unchanged; on: same order, non-core tools deferred, search tool last", () => {
    const off = chatTools(buildTools(ctx()), { deferRare: false });
    expect(wire(off)).toBe(wire(buildTools(ctx())));
    expect(wire(off)).not.toContain("defer_loading");
    expect(wire(off)).not.toContain("tool_search");

    const on = chatTools(buildTools(ctx()), { deferRare: true }) as SentTool[];
    expect(on.at(-1)).toEqual(TOOL_SEARCH);
    expect(on.slice(0, -1).map((t) => t.name)).toEqual(buildTools(ctx()).map((t) => t.name));
    for (const t of on.slice(0, -1)) expect(Boolean(t.defer_loading), t.name).toBe(!CORE_TOOLS.has(t.name));
    expect(on.some((t) => t.defer_loading && "cache_control" in t)).toBe(false);
  });

  it("is byte-stable across requests (deterministic order and flags)", () => {
    for (const deferRare of [false, true]) {
      const a = wire(chatTools(buildTools(ctx()), { deferRare }));
      const b = wire(chatTools(buildTools(ctx()), { deferRare }));
      expect(a).toBe(b);
    }
  });

  it("the agent defers tools only when enabled and only on the Claude API", async () => {
    const api = capture();
    await respond({ db, client: api.client, deferTools: true }, "hi");
    await respond({ db, client: api.client, deferTools: true }, "hi again");
    await respond({ db, client: api.client }, "and once more");
    const [first, second, plain] = api.seen.map(sentTools);
    expect(first!.at(-1)).toEqual(TOOL_SEARCH);
    expect(first!.filter((t) => t.defer_loading).length).toBeGreaterThan(10);
    expect(first!.filter((t) => !t.defer_loading && t.name !== TOOL_SEARCH.name).every((t) => CORE_TOOLS.has(t.name))).toBe(true);
    expect(wire(second)).toBe(wire(first)); // same bytes on the next turn
    expect(wire(plain)).not.toContain("defer_loading");
    expect(plain!.some((t) => t.name === TOOL_SEARCH.name)).toBe(false);

    const bedrock = capture(bedrockInfo);
    await respond({ db, client: bedrock.client, deferTools: true }, "hi");
    expect(wire(bedrock.seen[0]!.tools)).not.toContain("defer_loading");
    expect(wire(bedrock.seen[0]!.tools)).not.toContain("tool_search");
  });

  it("non-Claude providers (AI SDK) never see deferred flags or the search tool", async () => {
    const reply: LanguageModelV4GenerateResult = {
      content: [{ type: "text", text: "ok" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } },
      warnings: [],
    };
    const model = new MockLanguageModelV4({ doGenerate: async () => reply });
    const client: ClaudeClient = {
      beta: {
        get messages(): never {
          throw new Error("Claude SDK must not be used for this provider");
        },
      },
      provider: { kind: "openai", label: "OpenAI · test", webSearch: false, serverFallbacks: false },
      ai: { model: () => model, modelIds: { main: "test-main", fast: "test-main" }, prices: { main: { input: 0, output: 0 }, fast: { input: 0, output: 0 } } },
    };
    const r = await respond({ db, client, deferTools: true, chatModel: "claude-haiku-5-5" }, "hi");
    expect(r.text).toBe("ok");
    const sent = JSON.stringify(model.doGenerateCalls[0]!.tools);
    expect(sent).not.toContain("defer_loading");
    expect(sent).not.toContain("tool_search");
  });
});
