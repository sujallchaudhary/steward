import type { LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { type DB, getTrace, messages, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ClaudeClient, STOPPED_TEXT, type TurnProgress, respond, stepLabel } from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T08:30:00Z");
const now = () => NOW;
const SECRET_TITLE = "Surprise party for Priya";
const THOUGHT = "The user wants a task; I'll add it with create_task.";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(messages);
});

type Params = Record<string, unknown> & { tools: Array<{ name: string; run: (i: unknown) => Promise<string> }> };
const turn1 = { model: "claude-opus-5-5", content: [{ type: "thinking", thinking: THOUGHT, signature: "sig" }], stop_reason: "tool_use", usage: { input_tokens: 1200, output_tokens: 40, cache_creation_input_tokens: 3000 } };
const turn2 = { model: "claude-opus-5-5", content: [{ type: "text", text: "Added it." }], stop_reason: "end_turn", usage: { input_tokens: 300, output_tokens: 20, cache_read_input_tokens: 3000 } };

/** A stand-in for BetaMessageStream: `on()` listeners, then `finalMessage()`. */
function fakeStream(events: Array<["thinking" | "text", string]>, final: unknown) {
  const listeners: Record<string, Array<(d: string) => void>> = {};
  return {
    on(ev: string, fn: (d: string) => void) {
      (listeners[ev] ??= []).push(fn);
      return this;
    },
    async finalMessage() {
      for (const [ev, d] of events) for (const fn of listeners[ev] ?? []) fn(d);
      return final;
    },
  };
}

/** Claude tool runner, streamed or not: a thinking + tool round (create_task), then the reply. */
function claudeClient(seen: Array<{ params: Params; options?: { signal?: AbortSignal } }>, hooks: { beforeReply?: (signal?: AbortSignal) => Promise<void> } = {}): ClaudeClient {
  return {
    beta: {
      messages: {
        toolRunner: (params: Params, options?: { signal?: AbortSignal }) => {
          seen.push({ params, options });
          const stream = params.stream === true;
          return (async function* () {
            yield stream ? fakeStream([["thinking", THOUGHT.slice(0, 20)], ["thinking", THOUGHT.slice(20)]], turn1) : turn1;
            await params.tools.find((t) => t.name === "create_task")!.run({ title: SECRET_TITLE });
            await hooks.beforeReply?.(options?.signal);
            yield stream ? fakeStream([["text", "Added "], ["text", "it."]], turn2) : turn2;
          })();
        },
      },
    } as unknown as ClaudeClient["beta"],
  };
}

const stripStream = ({ stream: _s, ...rest }: Params) => rest;

describe("step labels", () => {
  it("are short and friendly, with a readable fallback", () => {
    expect(stepLabel("remember")).toBe("Saving a memory");
    expect(stepLabel("recall")).toBe("Searching memory");
    expect(stepLabel("list_tasks")).toBe("Checking your tasks");
    expect(stepLabel("web_search")).toBe("Searching the web");
    expect(stepLabel("mcp__google-drive__search_files")).toBe("Using Google Drive: search files");
    expect(stepLabel("brand_new_tool")).toBe("Brand new tool");
  });
});

describe("live progress (Claude)", () => {
  it("streams steps, thinking and text in order, with no tool arguments or output, and stores only the reply", async () => {
    const seen: Array<{ params: Params }> = [];
    const events: TurnProgress[] = [];
    const reply = await respond({ db, client: claudeClient(seen), now, onProgress: (e) => events.push(e) }, "add the party task", { channel: "dashboard" });
    expect(reply.text).toBe("Added it.");

    expect(events.map((e) => (e.kind === "step" ? `step:${e.status}` : e.kind))).toEqual(["thinking", "thinking", "step:running", "step:ok", "text", "text"]);
    const steps = events.filter((e) => e.kind === "step");
    expect(steps[0]).toMatchObject({ tool: "create_task", label: "Adding a task" });
    expect(steps[1]!.id).toBe(steps[0]!.id);
    expect(typeof steps[1]!.ms).toBe("number");
    // Privacy: the tool's input (the task title) and its output never ride along.
    const wire = JSON.stringify(events);
    expect(wire).not.toContain(SECRET_TITLE);
    expect(wire).not.toMatch(/Created task/i);
    expect(events.filter((e) => e.kind === "thinking").map((e) => (e as { delta: string }).delta).join("")).toBe(THOUGHT);

    // Thinking is display-only: the conversation holds the user turn and the final reply, nothing else.
    const stored = await db.select().from(messages);
    expect(stored.map((m) => m.content)).toEqual(["add the party task", "Added it."]);
    expect(JSON.stringify(stored)).not.toContain(THOUGHT.slice(0, 20));

    // Same usage/cost accounting as the non-streamed loop.
    const quiet = await respond({ db, client: claudeClient([]), now }, "add the party task");
    expect(reply.usage).toEqual(quiet.usage);
    expect(reply.costUsd).toBeCloseTo(quiet.costUsd, 10);
    const t = await getTrace(db, reply.traceId!);
    expect(t.tools).toEqual([{ name: "create_task", ok: true, ms: expect.any(Number) }]);
  });

  it("asks for summarized thinking on every turn and leaves the cache layout as it was", async () => {
    const streamed: Array<{ params: Params }> = [];
    const plain: Array<{ params: Params }> = [];
    await respond({ db, client: claudeClient(streamed), now, onProgress: () => {} }, "same words");
    await db.delete(messages);
    await respond({ db, client: claudeClient(plain), now }, "same words");
    const s = streamed[0]!.params;
    const p = plain[0]!.params;
    expect(s.stream).toBe(true);
    expect(p).not.toHaveProperty("stream");
    // Streaming is transport only: the request is otherwise what the Telegram path sends (same fields,
    // system blocks, tool order and replayed turns; only the trailing state snapshot is per request).
    const rest = stripStream(s);
    expect(Object.keys(rest)).toEqual(Object.keys(p));
    for (const k of Object.keys(p).filter((k) => k !== "tools" && k !== "messages")) expect(JSON.stringify(rest[k]), k).toBe(JSON.stringify(p[k]));
    expect(rest.tools.map((t) => t.name)).toEqual(p.tools.map((t) => t.name));
    expect(JSON.stringify((rest.messages as unknown[]).slice(0, -1))).toBe(JSON.stringify((p.messages as unknown[]).slice(0, -1)));
    expect(p.thinking).toEqual({ type: "adaptive", display: "summarized" });
    // Markers unchanged: system prompt + memory block (1 h), newest user turn (1 h), top-level automatic.
    const hour = { type: "ephemeral", ttl: "1h" };
    expect(p.cache_control).toEqual(hour);
    expect((p.system as Array<{ cache_control?: unknown }>).map((b) => b.cache_control)).toEqual([hour, hour]);
    const msgs = p.messages as Array<{ role: string; content: unknown }>;
    expect(msgs.at(-2)).toEqual({ role: "user", content: [{ type: "text", text: "same words", cache_control: hour }] });
    expect(msgs.at(-1)!.role).toBe("system");
  });

  it("a stopped turn keeps what ran, stores only \"(stopped)\" and no partial text", async () => {
    const ctl = new AbortController();
    const seen: Array<{ params: Params; options?: { signal?: AbortSignal } }> = [];
    const client = claudeClient(seen, {
      beforeReply: async (signal) => {
        ctl.abort();
        if (signal?.aborted) throw Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" });
      },
    });
    const reply = await respond({ db, client, now, onProgress: () => {}, signal: ctl.signal }, "add the party task");
    expect(seen[0]!.options?.signal).toBe(ctl.signal);
    expect(reply).toMatchObject({ text: STOPPED_TEXT, stopReason: "stopped" });
    const stored = await db.select().from(messages);
    expect(stored.map((m) => m.content)).toEqual(["add the party task", STOPPED_TEXT]);
  });
});

// ---------- AI SDK providers ----------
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
    } as unknown as ClaudeClient["beta"],
    provider: { kind: "openai", label: "OpenAI · test", webSearch: false, serverFallbacks: false },
    ai: { model: () => model, modelIds: { main: "test-main", fast: "test-fast" }, prices: { main: { input: 2, output: 8 }, fast: { input: 2, output: 8 } } },
  };
}

function aiModel() {
  let gen = 0;
  let str = 0;
  return new MockLanguageModelV4({
    doGenerate: async () =>
      gen++ === 0
        ? {
            content: [{ type: "tool-call", toolCallId: "t1", toolName: "create_task", input: JSON.stringify({ title: SECRET_TITLE }) }],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: usage(2000, 30),
            warnings: [],
          }
        : { content: [{ type: "text", text: "Added it." }], finishReason: { unified: "stop", raw: "stop" }, usage: usage(500, 20, 400), warnings: [] },
    doStream: async () => {
      const parts: LanguageModelV4StreamPart[] =
        str++ === 0
          ? [
              { type: "stream-start", warnings: [] },
              { type: "reasoning-start", id: "r1" },
              { type: "reasoning-delta", id: "r1", delta: "Need a task." },
              { type: "reasoning-end", id: "r1" },
              { type: "tool-call", toolCallId: "t1", toolName: "create_task", input: JSON.stringify({ title: SECRET_TITLE }) },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: usage(2000, 30) },
            ]
          : [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "x1" },
              { type: "text-delta", id: "x1", delta: "Added " },
              { type: "text-delta", id: "x1", delta: "it." },
              { type: "text-end", id: "x1" },
              { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(500, 20, 400) },
            ];
      return { stream: convertArrayToReadableStream(parts) };
    },
  });
}

describe("live progress (AI SDK)", () => {
  it("streams reasoning, steps and text, with the same final reply, usage and cost as generateText", async () => {
    const events: TurnProgress[] = [];
    const streamed = await respond({ db, client: aiClient(aiModel()), now, onProgress: (e) => events.push(e) }, "add the party task");
    await db.delete(messages);
    const plain = await respond({ db, client: aiClient(aiModel()), now }, "add the party task");

    expect(streamed.text).toBe("Added it.");
    expect(streamed.text).toBe(plain.text);
    expect(streamed.usage).toEqual(plain.usage);
    expect(streamed.costUsd).toBeCloseTo(plain.costUsd, 10);
    expect(streamed.stopReason).toBe(plain.stopReason);

    expect(events.map((e) => (e.kind === "step" ? `step:${e.status}` : e.kind))).toEqual(["thinking", "step:running", "step:ok", "text", "text"]);
    expect(JSON.stringify(events)).not.toContain(SECRET_TITLE);
    const stored = await db.select().from(messages);
    expect(stored.map((m) => m.content)).toEqual(["add the party task", "Added it."]);
  });
});
