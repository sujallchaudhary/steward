import { Output, generateText, jsonSchema, stepCountIs, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CHATGPT_RESPONSES_URL,
  ChatGptError,
  type ChatGptOutcome,
  aiCostUsd,
  chatgptDefaults,
  chatgptErrorFrom,
  chatgptModelsFrom,
  createChatGptFetch,
  createClaudeClient,
  rewriteResponsesBody,
} from "../src/index.ts";
import { failedStream, textStream, toolCallStream, truncatedStream } from "./fixtures/chatgpt-sse.ts";

const MODEL = "gpt-6.2-sol";
const sseResponse = (body: string, requestId = "req_123") => new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": requestId } });
const jsonResponse = (status: number, body: unknown, requestId = "req_err") => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-request-id": requestId } });

type Failure = { statusCode?: number; message: string; responseBody?: string };
const failure = (p: Promise<unknown>): Promise<Failure> =>
  p.then(
    () => {
      throw new Error("expected a failure");
    },
    (e: unknown) => e as Failure,
  );

function harness(reply: (body: Record<string, unknown>, n: number) => Response) {
  const calls: Array<{ url: string; auth: string | null; accept: string | null; body: Record<string, unknown> }> = [];
  const outcomes: ChatGptOutcome[] = [];
  const net = vi.fn(async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const h = new Headers(init?.headers);
    calls.push({ url, auth: h.get("authorization"), accept: h.get("accept"), body });
    return reply(body, calls.length);
  });
  let token = "tok-1";
  const chatgptFetch = createChatGptFetch({ accessToken: async () => token, fetch: net, onOutcome: (o) => outcomes.push(o) });
  const client = createClaudeClient({ kind: "chatgpt", model: MODEL, fastModel: "gpt-6-luna", fetch: chatgptFetch, prices: { main: { input: 0, output: 0 }, fast: { input: 0, output: 0 } } });
  return { calls, outcomes, client, net, setToken: (t: string) => (token = t) };
}

describe("ChatGPT plan: request body rules", () => {
  it("forces store:false and stream:true, strips unsupported fields, hosted tools and system roles", () => {
    const { body, wantsStream } = rewriteResponsesBody({
      model: MODEL,
      input: [{ role: "system", content: "be brief" }, { type: "message", role: "system", content: "x" }, { role: "user", content: "hi" }],
      temperature: 0.2,
      top_p: 1,
      max_output_tokens: 16,
      metadata: { a: 1 },
      previous_response_id: "resp_0",
      user: "u",
      truncation: "auto",
      safety_identifier: "s",
      prompt_cache_retention: "24h",
      store: true,
      tools: [{ type: "function", name: "f", parameters: {} }, { type: "web_search" }, { type: "file_search" }],
    });
    expect(wantsStream).toBe(false);
    expect(body).toMatchObject({ model: MODEL, store: false, stream: true });
    for (const f of ["temperature", "top_p", "max_output_tokens", "metadata", "previous_response_id", "user", "truncation", "safety_identifier", "prompt_cache_retention"]) expect(body).not.toHaveProperty(f);
    expect(body.input).toEqual([{ role: "developer", content: "be brief" }, { type: "message", role: "developer", content: "x" }, { role: "user", content: "hi" }]);
    expect(body.tools).toEqual([{ type: "function", name: "f", parameters: {} }]);
  });

  it("drops fields an unsupported_capability error named, never the essentials", () => {
    const { body } = rewriteResponsesBody({ model: MODEL, input: [], reasoning: { summary: "auto" }, text: { verbosity: "low" } }, new Set(["reasoning", "model", "input"]));
    expect(body).not.toHaveProperty("reasoning");
    expect(body).toMatchObject({ model: MODEL, input: [], text: { verbosity: "low" } });
  });
});

describe("ChatGPT plan: the fetch adapter under the AI SDK", () => {
  it("non-streaming generateText: bearer injected, body rewritten, synthetic JSON from response.completed (text + usage)", async () => {
    const h = harness(() => sseResponse(textStream(MODEL, "Hello, world!")));
    const r = await generateText({ model: h.client.ai!.model("main"), system: "Be brief.", prompt: "Say hello", maxOutputTokens: 16, temperature: 0.3 });
    expect(r.text).toBe("Hello, world!");
    expect(r.usage.inputTokens).toBe(12);
    expect(r.usage.outputTokens).toBe(3);
    expect(h.calls).toHaveLength(1);
    const c = h.calls[0]!;
    expect(c.url).toBe(CHATGPT_RESPONSES_URL);
    expect(c.auth).toBe("Bearer tok-1");
    expect(c.accept).toBe("text/event-stream");
    expect(c.body).toMatchObject({ model: MODEL, store: false, stream: true });
    expect(c.body).not.toHaveProperty("max_output_tokens");
    expect(c.body).not.toHaveProperty("temperature");
    const roles = (c.body.input as Array<{ role?: string }>).map((i) => i.role);
    expect(roles).not.toContain("system");
    expect(roles[0]).toBe("developer");
    expect(h.outcomes).toEqual([{ ok: true }]);
    // $0 plan usage, tokens still known.
    expect(aiCostUsd(h.client.ai!, "main", { input: 12, output: 3 })).toBe(0);
  });

  it("uses a fresh access token on every request", async () => {
    const h = harness(() => sseResponse(textStream(MODEL, "ok")));
    await generateText({ model: h.client.ai!.model("main"), prompt: "1" });
    h.setToken("tok-2");
    await generateText({ model: h.client.ai!.model("fast"), prompt: "2" });
    expect(h.calls.map((c) => [c.auth, c.body.model])).toEqual([
      ["Bearer tok-1", MODEL],
      ["Bearer tok-2", "gpt-6-luna"],
    ]);
  });

  it("tool calls come back from the synthetic JSON, and the follow-up request replays the history in full", async () => {
    const h = harness((_b, n) => sseResponse(n === 1 ? toolCallStream(MODEL, "get_time", { tz: "UTC" }) : textStream(MODEL, "It is noon.")));
    const r = await generateText({
      model: h.client.ai!.model("main"),
      prompt: "What time is it?",
      tools: { get_time: tool({ description: "time", inputSchema: jsonSchema<{ tz: string }>({ type: "object", properties: { tz: { type: "string" } }, required: ["tz"] }), execute: async () => "12:00" }) },
      stopWhen: stepCountIs(3),
    });
    // First step: the function call was parsed from the synthetic JSON.
    expect(h.calls[0]!.body.tools).toEqual([expect.objectContaining({ type: "function", name: "get_time" })]);
    expect(h.calls).toHaveLength(2);
    const input = h.calls[1]!.body.input as Array<Record<string, unknown>>;
    expect(input.some((i) => i.type === "function_call" && i.call_id === "call_1")).toBe(true);
    expect(input.some((i) => i.type === "function_call_output" && i.call_id === "call_1")).toBe(true);
    expect(input.some((i) => i.type === "item_reference")).toBe(false);
    expect(h.calls[1]!.body).not.toHaveProperty("previous_response_id");
    expect(r.steps[0]!.toolCalls[0]).toMatchObject({ toolName: "get_time", input: { tz: "UTC" } });
    expect(r.text).toBe("It is noon.");
  });

  it("structured output: text.format json_schema goes out and the answer parses", async () => {
    const h = harness(() => sseResponse(textStream(MODEL, JSON.stringify({ answer: "yes", score: 0.9 }))));
    const schema = z.object({ answer: z.string(), score: z.number() });
    const r = await generateText({ model: h.client.ai!.model("main"), system: "s", prompt: "p", output: Output.object({ schema }) });
    expect(r.output).toEqual({ answer: "yes", score: 0.9 });
    expect(h.calls[0]!.body.text).toMatchObject({ format: { type: "json_schema" } });
  });

  it("streaming passes the events through and reports completion", async () => {
    const h = harness(() => sseResponse(textStream(MODEL, "Streamed reply")));
    const r = streamText({ model: h.client.ai!.model("main"), prompt: "hi" });
    expect(await r.text).toBe("Streamed reply");
    expect(h.calls[0]!.body).toMatchObject({ stream: true, store: false });
    expect(h.outcomes).toEqual([{ ok: true }]);
  });

  it("a usage-limit 429 keeps status, code and request id and says Manage usage", async () => {
    const h = harness(() => jsonResponse(429, { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit", param: null } }, "req_limit"));
    const err = await failure(generateText({ model: h.client.ai!.model("main"), prompt: "hi", maxRetries: 0 }));
    expect(err.statusCode).toBe(429);
    expect(err.message).toContain("Usage limit reached · Manage usage");
    expect(err.message).toContain("subscription_sharing_usage_limit_exceeded");
    expect(err.message).toContain("req_limit");
    expect(JSON.parse(err.responseBody!).error.code).toBe("subscription_sharing_usage_limit_exceeded");
    expect(h.outcomes[0]).toMatchObject({ ok: false, error: { kind: "usage_limit", status: 429, requestId: "req_limit" } });
  });

  it("a response.failed after the stream opened becomes the mapped error (non-streaming and streaming)", async () => {
    const h = harness(() => sseResponse(failedStream(MODEL, "subscription_sharing_usage_limit_exceeded")));
    const err = await failure(generateText({ model: h.client.ai!.model("main"), prompt: "hi", maxRetries: 0 }));
    expect(err.statusCode).toBe(429);
    expect(err.message).toContain("Usage limit reached");
    const s = streamText({ model: h.client.ai!.model("main"), prompt: "hi", maxRetries: 0, onError: () => {} });
    const parts: unknown[] = [];
    for await (const p of s.fullStream) if ((p as { type: string }).type === "error") parts.push(p);
    expect(JSON.stringify(parts)).toContain("Usage limit reached");
    expect(h.outcomes.map((o) => (o.ok ? "ok" : o.error.kind))).toEqual(["usage_limit", "usage_limit"]);
  });

  it("a stream that ends without response.completed is an error, never a success", async () => {
    const h = harness(() => sseResponse(truncatedStream(MODEL)));
    const err = await failure(generateText({ model: h.client.ai!.model("main"), prompt: "hi", maxRetries: 0 }));
    expect(err.message).toContain("stopped before it finished");
    expect(h.outcomes[0]).toMatchObject({ ok: false, error: { kind: "stream" } });
  });

  it("unsupported_capability: drops error.param and retries once with the different body; not the same body again", async () => {
    const h = harness((body, n) =>
      n === 1 && "reasoning" in body
        ? jsonResponse(400, { error: { code: "subscription_sharing_unsupported_capability", message: "nope", param: "reasoning.summary" } })
        : sseResponse(textStream(MODEL, "fine")),
    );
    const f = createChatGptFetch({ accessToken: async () => "t", fetch: h.net });
    const res = await f(CHATGPT_RESPONSES_URL, { method: "POST", body: JSON.stringify({ model: MODEL, input: [], reasoning: { summary: "auto" } }) });
    expect(res.status).toBe(200);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.body).not.toHaveProperty("reasoning");
    // A param that can't be dropped is returned as the error, without a retry.
    const h2 = harness(() => jsonResponse(400, { error: { code: "subscription_sharing_unsupported_capability", message: "model", param: "model" } }));
    const f2 = createChatGptFetch({ accessToken: async () => "t", fetch: h2.net });
    const res2 = await f2(CHATGPT_RESPONSES_URL, { method: "POST", body: JSON.stringify({ model: "x", input: [] }) });
    expect(res2.status).toBe(400);
    expect(h2.calls).toHaveLength(1);
  });

  it("admit() refuses locally (no network), and a signed-out token source becomes a 401 with a clear message", async () => {
    const net = vi.fn();
    const refused = createChatGptFetch({ accessToken: async () => "t", fetch: net, admit: () => chatgptErrorFrom(429, { error: { code: "subscription_sharing_usage_limit_exceeded" } }) });
    const r = await refused(CHATGPT_RESPONSES_URL, { method: "POST", body: "{}" });
    expect(r.status).toBe(429);
    expect(net).not.toHaveBeenCalled();
    const signedOut = createChatGptFetch({
      accessToken: async () => {
        throw new ChatGptError("signed_out", "You're signed out of ChatGPT.", 401);
      },
      fetch: net,
    });
    const r2 = await signedOut(CHATGPT_RESPONSES_URL, { method: "POST", body: "{}" });
    expect(r2.status).toBe(401);
    expect(((await r2.json()) as { error: { message: string } }).error.message).toContain("signed out");
  });

  it("only talks to api.openai.com/v1", async () => {
    const f = createChatGptFetch({ accessToken: async () => "t", fetch: vi.fn() });
    await expect(f("https://evil.example/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(/api\.openai\.com/);
  });
});

describe("ChatGPT plan: error mapping", () => {
  const cases: Array<[number, unknown, string, RegExp]> = [
    [429, { error: { code: "subscription_sharing_usage_limit_exceeded" } }, "usage_limit", /Usage limit reached · Manage usage: https:\/\/chatgpt\.com\/settings\/usage/],
    [403, { error: { code: "subscription_sharing_user_not_eligible" } }, "not_eligible", /isn't available for this account/],
    [503, { error: { code: "subscription_sharing_usage_unavailable" } }, "unavailable", /temporarily unavailable/],
    [503, { error: { code: "subscription_sharing_user_unavailable" } }, "unavailable", /temporarily unavailable/],
    [503, { detail: "direct routing unavailable" }, "unavailable", /temporarily unavailable/],
    [400, { error: { code: "subscription_sharing_unsupported_capability", param: "tools[0]" } }, "unsupported", /tools\[0\]/],
    [401, { error: { code: "subscription_sharing_invalid_user" } }, "invalid_user", /Sign in with ChatGPT again/],
    [403, { error: { code: "chatpass_v2_scope_not_authorized" } }, "config", /configuration problem/],
    [403, { error: { code: "chatpass_v2_invalid_authorization_context" } }, "config", /configuration problem/],
    [403, { error: { code: "subscription_sharing_route_not_supported" } }, "route", /doesn't allow/],
    [500, { error: { message: "boom", type: "server_error" } }, "other", /ChatGPT said: boom/],
  ];
  it.each(cases)("HTTP %i %j → %s", (status, body, kind, text) => {
    const e = chatgptErrorFrom(status, body, "req_9");
    expect(e.kind).toBe(kind);
    expect(e.status).toBe(status);
    expect(e.message).toMatch(text);
    expect(e.message).toContain("req_9");
  });
});

describe("ChatGPT plan: model list", () => {
  it("keeps visibility list in order, shows display_name, uses slug; picks main and a small fast model", () => {
    const models = chatgptModelsFrom({
      models: [
        { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list" },
        { slug: "hidden-model", display_name: "Hidden", visibility: "hide" },
        { slug: "gpt-6-luna", display_name: "GPT-6 Luna", visibility: "list" },
        { slug: "gpt-6-mini", display_name: "GPT-6 mini", visibility: "list" },
        { slug: "gpt-6.2-sol", display_name: "dup", visibility: "list" },
      ],
    });
    expect(models.map((m) => [m.id, m.name, m.recommended])).toEqual([
      ["gpt-6.2-sol", "GPT-6.2 Sol", "main"],
      ["gpt-6-luna", "GPT-6 Luna", "fast"],
      ["gpt-6-mini", "GPT-6 mini", undefined],
    ]);
    expect(models.every((m) => m.price?.input === 0 && m.price.output === 0)).toBe(true);
    expect(chatgptDefaults(models)).toEqual({ main: "gpt-6.2-sol", fast: "gpt-6-luna" });
    expect(chatgptDefaults(chatgptModelsFrom({ models: [{ slug: "only", visibility: "list" }] }))).toEqual({ main: "only", fast: "only" });
    expect(chatgptDefaults([])).toBeNull();
  });
});
