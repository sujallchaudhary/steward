import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { type DB, getTrace, listTraces, messages, setTraceFeedback, traceConversation, traceStatsByDay, traces, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { MockLanguageModelV4 } from "ai/test";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ClaudeClient, estimateCostUsd, respond } from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T08:30:00Z"); // 14:00 in Kolkata
const now = () => NOW;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(traces);
});

/** Claude tool runner: one tool round (create_task, then a failing update_task), then the reply. */
function claudeClient(): ClaudeClient {
  return {
    beta: {
      messages: {
        toolRunner: (params: { tools: Array<{ name: string; run: (i: unknown) => Promise<string> }> }) =>
          (async function* () {
            yield {
              model: "claude-opus-5-5",
              content: [],
              stop_reason: "tool_use",
              usage: { input_tokens: 1200, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 3000 },
            };
            await params.tools.find((t) => t.name === "create_task")!.run({ title: "Call the bank" });
            await params.tools.find((t) => t.name === "update_task")!.run({ id: "ffffffff", status: "done" }).catch(() => "error");
            yield {
              model: "claude-opus-5-5",
              content: [{ type: "text", text: "Added: Call the bank." }],
              stop_reason: "end_turn",
              usage: { input_tokens: 300, output_tokens: 20, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 },
            };
          })(),
      },
    } as unknown as ClaudeClient["beta"],
  };
}

const usage = (input: number, output: number, cacheRead = 0): LanguageModelV4GenerateResult["usage"] => ({
  inputTokens: { total: input, noCache: input - cacheRead, cacheRead, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});

function aiClient(model: MockLanguageModelV4): ClaudeClient {
  return {
    beta: {
      get messages(): never {
        throw new Error("Claude SDK must not be used for this provider");
      },
    },
    provider: { kind: "openai", label: "OpenAI · test", webSearch: false, serverFallbacks: false },
    ai: { model: () => model, modelIds: { main: "test-main", fast: "test-fast" }, prices: { main: { input: 2, output: 8 }, fast: { input: 2, output: 8 } } },
  };
}

describe("traces from respond()", () => {
  it("Claude path: one trace with summed tokens, cost, tools (with ok), message ids and channel", async () => {
    const reply = await respond({ db, client: claudeClient(), now }, "remind me to call the bank", { channel: "telegram" });
    expect(reply.traceId).toBeTruthy();
    const all = await listTraces(db);
    expect(all).toHaveLength(1);
    const t = all[0]!;
    expect(t.id).toBe(reply.traceId);
    expect(t).toMatchObject({
      channel: "telegram",
      route: "chat",
      model: "claude-opus-5-5",
      inputTokens: 1500,
      outputTokens: 60,
      cacheReadTokens: 3000,
      cacheWriteTokens: 3000,
      stopReason: "end_turn",
      error: null,
      retrieved: [],
    });
    expect(t.tools).toEqual([
      { name: "create_task", ok: true, ms: expect.any(Number) },
      { name: "update_task", ok: false, ms: expect.any(Number) },
    ]);
    const expected =
      estimateCostUsd("claude-opus-5-5", { input_tokens: 1200, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 3000 }) +
      estimateCostUsd("claude-opus-5-5", { input_tokens: 300, output_tokens: 20, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 });
    expect(t.costUsd).toBeCloseTo(expected, 6);
    expect(t.createdAt.toISOString()).toBe(NOW.toISOString());
    expect(t.durationMs).toBeGreaterThanOrEqual(0);

    const [user] = await db.select().from(messages).where(eq(messages.id, t.userMessageId!));
    const [assistant] = await db.select().from(messages).where(eq(messages.id, t.assistantMessageId!));
    expect(user?.content).toBe("remind me to call the bank");
    expect(assistant?.content).toBe("Added: Call the bank.");
  });

  it("AI SDK path: trace with the provider's model id, tokens, cost and tools", async () => {
    let call = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () =>
        call++ === 0
          ? {
              content: [{ type: "tool-call", toolCallId: "t1", toolName: "create_task", input: JSON.stringify({ title: "Renew passport" }) }],
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: usage(2000, 30),
              warnings: [],
            }
          : { content: [{ type: "text", text: "Added: Renew passport." }], finishReason: { unified: "stop", raw: "stop" }, usage: usage(500, 20, 400), warnings: [] },
    });
    const reply = await respond({ db, client: aiClient(model), now }, "renew passport", { channel: "whatsapp" });
    const t = await getTrace(db, reply.traceId!);
    expect(t).toMatchObject({ channel: "whatsapp", model: "test-main", inputTokens: 2500, outputTokens: 50, cacheReadTokens: 400, stopReason: "stop" });
    expect(t.tools).toEqual([{ name: "create_task", ok: true, ms: expect.any(Number) }]);
    expect(t.costUsd).toBeCloseTo((2500 * 2 + 50 * 8) / 1_000_000, 8);
    expect(t.assistantMessageId).toBeTruthy();
  });

  it("records guardrail blocks and model errors as traces too", async () => {
    await respond({ db, client: claudeClient(), now, dailyBudgetUsd: 0 }, "hello");
    const broken: ClaudeClient = {
      beta: {
        messages: {
          toolRunner: () =>
            (async function* () {
              throw new Error("overloaded");
            })(),
        },
      } as unknown as ClaudeClient["beta"],
    };
    await expect(respond({ db, client: broken, now }, "are you there?")).rejects.toThrow("overloaded");
    const [failed, blocked] = await listTraces(db); // same timestamp: order by insert isn't guaranteed, so sort
    const rows = [failed!, blocked!].sort((a, b) => (a.error ? 1 : -1));
    expect(rows[0]).toMatchObject({ stopReason: "blocked:budget", costUsd: 0, userMessageId: null });
    expect(rows[1]).toMatchObject({ error: "overloaded", assistantMessageId: null });
    expect(rows[1]!.userMessageId).toBeTruthy();
  });
});

describe("trace services", () => {
  it("stores 👍/👎 with an optional note, clears it, and aggregates per day", async () => {
    const reply = await respond({ db, client: claudeClient(), now }, "add call the bank");
    const down = await setTraceFeedback(db, reply.traceId!.slice(0, 8), { feedback: "down", note: "  should have asked first " }, NOW);
    expect(down).toMatchObject({ feedback: "down", feedbackNote: "should have asked first" });
    expect(down.feedbackAt?.toISOString()).toBe(NOW.toISOString());

    const [day] = await traceStatsByDay(db, new Date("2026-12-15T18:30:00Z"), "Asia/Kolkata");
    expect(day).toMatchObject({ day: "2026-12-16", turns: 1, cacheReadTokens: 3000, cacheWriteTokens: 3000, thumbsDown: 1, thumbsUp: 0 });
    expect(day!.costPerTurn).toBeCloseTo(day!.costUsd, 8);

    const conv = await traceConversation(db, await getTrace(db, reply.traceId!));
    expect(conv.user?.content).toBe("add call the bank");
    expect(conv.reply?.content).toBe("Added: Call the bank.");
    expect(conv.history.length).toBeGreaterThan(0);

    const cleared = await setTraceFeedback(db, reply.traceId!, { feedback: null, note: "ignored" }, NOW);
    expect(cleared).toMatchObject({ feedback: null, feedbackNote: null, feedbackAt: null });
  });
});
