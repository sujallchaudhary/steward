import { type DB, listTasks, llmUsage, toolCalls, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ClaudeClient, ROUTES, createClaudeClient, providerOf, respond, structured } from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T10:00:00Z");

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

const usage = (input: number, output: number): LanguageModelV4GenerateResult["usage"] => ({
  inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});
const text = (t: string): LanguageModelV4GenerateResult => ({ content: [{ type: "text", text: t }], finishReason: { unified: "stop", raw: "stop" }, usage: usage(1000, 100), warnings: [] });

/** A non-Claude client around mock models, priced at $2 / $8 per million tokens. */
function mockClient(main: MockLanguageModelV4, fast = main): ClaudeClient {
  return {
    beta: {
      get messages(): never {
        throw new Error("Claude SDK must not be used for this provider");
      },
    },
    provider: { kind: "openai", label: "OpenAI · test-model", webSearch: false, serverFallbacks: false },
    ai: { model: (tier) => (tier === "fast" ? fast : main), modelIds: { main: "test-main", fast: "test-fast" }, prices: { main: { input: 2, output: 8 }, fast: { input: 2, output: 8 } } },
  };
}

describe("any provider through the AI SDK", () => {
  it("builds clients for non-Claude providers and needs a model id", () => {
    expect(() => createClaudeClient({ kind: "openai", apiKey: "sk-test" })).toThrow(/model id/);
    const c = createClaudeClient({ kind: "ollama", model: "llama3.3", fastModel: "qwen3:4b" });
    expect(providerOf(c)).toMatchObject({ kind: "ollama", webSearch: false });
    expect(c.ai?.modelIds).toEqual({ main: "llama3.3", fast: "qwen3:4b" });
    expect(() => c.beta.messages).toThrow(/needs Claude/);
    expect(() => createClaudeClient({ kind: "openai-compatible", model: "x" })).toThrow(/base URL/);
    expect(createClaudeClient({ kind: "openrouter", model: "some/model", apiKey: "k" }).ai?.modelIds.fast).toBe("some/model");
  });

  it("structured output uses the fast model for fast routes and records cost at the entered prices", async () => {
    const fast = new MockLanguageModelV4({ doGenerate: async () => text(JSON.stringify({ label: "deep_work" })) });
    const main = new MockLanguageModelV4({ doGenerate: async () => text("{}") });
    const out = await structured(
      { db, client: mockClient(main, fast), now: () => NOW },
      { route: ROUTES.classify, routeName: "classify", system: "Label it.", user: "Cursor", schema: z.object({ label: z.string() }) },
    );
    expect(out).toEqual({ label: "deep_work" });
    expect(fast.doGenerateCalls).toHaveLength(1);
    expect(main.doGenerateCalls).toHaveLength(0);
    const [row] = await db.select().from(llmUsage);
    expect(row).toMatchObject({ route: "classify", model: "test-fast", inputTokens: 1000, outputTokens: 100 });
    expect(row!.costUsd).toBeCloseTo((1000 * 2 + 100 * 8) / 1_000_000, 8);
  });

  it("runs the chat agent with Steward's real tools: tool call → task created, audited, then a reply", async () => {
    let call = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () =>
        call++ === 0
          ? {
              content: [{ type: "tool-call", toolCallId: "t1", toolName: "create_task", input: JSON.stringify({ title: "Send the invoice to Acme", due: "2026-12-18" }) }],
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: usage(3000, 50),
              warnings: [],
            }
          : text("Done: I'll remind you to send the invoice on Friday 18 Dec."),
    });
    const reply = await respond({ db, client: mockClient(model), now: () => NOW }, "remind me to send the invoice to Acme on friday");
    expect(reply.text).toContain("Friday 18 Dec");
    expect((await listTasks(db, { search: "invoice" }))[0]?.title).toBe("Send the invoice to Acme");
    expect((await db.select().from(toolCalls)).some((t) => t.tool === "create_task" && t.ok)).toBe(true);
    expect(reply.usage.input).toBe(4000); // both steps counted
    // The model saw Steward's system prompt, memory and the state snapshot with the user's turn.
    const first = model.doGenerateCalls[0]!;
    expect(JSON.stringify(first.prompt)).toContain("Manual of Me");
    expect(JSON.stringify(first.prompt)).toContain("<state>");
    expect(first.tools?.some((t) => t.name === "create_task")).toBe(true);
  });

  it("returns tool errors to the model so it can recover, and stops after 10 steps", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "tool-call", toolCallId: `t${Math.random()}`, toolName: "update_task", input: JSON.stringify({ id: "zzzz9999", status: "done" }) }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: usage(100, 10),
        warnings: [],
      }),
    });
    const reply = await respond({ db, client: mockClient(model), now: () => NOW }, "mark that thing done");
    expect(model.doGenerateCalls).toHaveLength(10);
    expect(reply.text).toMatch(/ran out of steps/);
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toMatch(/Invalid id|No record/); // the error went back as the tool result
  });
});
