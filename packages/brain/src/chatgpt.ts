/**
 * ChatGPT plan usage ("Continue with ChatGPT"), request side: the owner's ChatGPT Plus/Pro plan pays
 * for Steward's model calls through OpenAI's Responses API with an OAuth access token instead of an
 * API key. Spec: https://developers.openai.com/siwc/token-sharing-open-source (models-and-inference,
 * errors-and-recovery, preview-limitations).
 *
 * Steward talks to it through the Vercel AI SDK's OpenAI Responses model (provider.ts, runtime
 * "chatgpt") with the fetch built here (`createChatGptFetch`), which:
 *   - sends `Authorization: Bearer <fresh access token>` (from the server's token keeper, per request);
 *   - rewrites every body to the plan route's rules: `store: false`, `stream: true`, no
 *     `previous_response_id`, none of the unsupported fields, no hosted tools, no system-role items
 *     (they become developer messages);
 *   - for a call the SDK made without streaming (generateText / structured output / the connection
 *     check), reads the event stream and answers with the `response` object of `response.completed`
 *     as ordinary JSON, so every existing call site works unchanged;
 *   - turns failures (HTTP errors, `response.failed`, `error` events, a stream that ends early) into
 *     errors with a clear message that keeps the exact status, `error.code`, `error.param` and
 *     request id. It never switches to another billing path.
 * OAuth itself (sign-in, refresh, revoke) lives in the server (apps/server/src/integrations/chatgpt-signin.ts).
 */
import type { CatalogModel } from "./catalog/providers.ts";

export const CHATGPT_API_BASE = "https://api.openai.com/v1";
export const CHATGPT_RESPONSES_URL = `${CHATGPT_API_BASE}/responses`;
export const CHATGPT_MODELS_URL = `${CHATGPT_API_BASE}/models`;
/** ChatGPT Settings → Usage: where the owner reviews usage and the limits for Steward. */
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

/** Responses fields the plan route rejects (preview-limitations), plus server-side conversation state. */
export const CHATGPT_UNSUPPORTED_FIELDS = [
  "background",
  "conversation",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "moderation",
  "multi_agent",
  "prompt",
  "prompt_cache_retention",
  "safety_identifier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
  "previous_response_id",
] as const;

/** Top-level fields that can never be dropped to satisfy an `unsupported_capability` error. */
const ESSENTIAL_FIELDS = new Set(["model", "input", "stream", "store", "instructions"]);
/** Client-side tool kinds; every other tool type is a hosted tool the plan route doesn't run. */
const CLIENT_TOOL_TYPES = new Set(["function", "custom", "namespace"]);

export type ChatGptErrorKind =
  | "usage_limit"
  | "not_eligible"
  | "unavailable"
  | "unsupported"
  | "invalid_user"
  | "route"
  | "config"
  | "signed_out"
  | "plan_disabled"
  | "stream"
  | "other";

/** A ChatGPT plan failure, with what OpenAI returned (status, code, param, request id) kept as is. */
export class ChatGptError extends Error {
  constructor(
    readonly kind: ChatGptErrorKind,
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly param?: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ChatGptError";
  }
}

const KIND_BY_CODE: Record<string, ChatGptErrorKind> = {
  subscription_sharing_usage_limit_exceeded: "usage_limit",
  subscription_sharing_user_not_eligible: "not_eligible",
  subscription_sharing_usage_unavailable: "unavailable",
  subscription_sharing_user_unavailable: "unavailable",
  subscription_sharing_unsupported_capability: "unsupported",
  subscription_sharing_invalid_user: "invalid_user",
  subscription_sharing_route_not_supported: "route",
};

export function chatgptErrorKind(code: string | undefined, status: number): ChatGptErrorKind {
  if (code && KIND_BY_CODE[code]) return KIND_BY_CODE[code]!;
  if (code?.startsWith("chatpass_v2_")) return "config";
  if (status === 503) return "unavailable";
  if (status === 401) return "invalid_user";
  return "other";
}

/** The sentence the owner sees for each kind (the code and request id are appended). */
export function chatgptErrorText(kind: ChatGptErrorKind, detail?: string, param?: string): string {
  switch (kind) {
    case "usage_limit":
      return `Usage limit reached · Manage usage: ${CHATGPT_USAGE_URL}. Your ChatGPT plan (or the limit you set for Steward) is used up for now, so Steward paused requests that use it. Nothing was charged elsewhere.`;
    case "not_eligible":
      return "ChatGPT plan usage isn't available for this account, workspace or plan. Connect another model under Connectors → Models.";
    case "unavailable":
      return "ChatGPT is temporarily unavailable for plan usage. Steward keeps your sign-in; try again in a few minutes.";
    case "unsupported":
      return `ChatGPT plan usage doesn't support part of this request${param ? ` (${param})` : ""}.`;
    case "invalid_user":
      return "ChatGPT couldn't confirm your sign-in for plan usage. Sign in with ChatGPT again under Connectors → Models.";
    case "route":
      return "ChatGPT plan usage doesn't allow this kind of request.";
    case "config":
      return "ChatGPT didn't authorize Steward's request (a sign-in or grant configuration problem). Sign in with ChatGPT again; if it keeps happening, report it.";
    case "signed_out":
      return "You're signed out of ChatGPT. Sign in again with Continue with ChatGPT under Connectors → Models.";
    case "plan_disabled":
      return "ChatGPT plan usage wasn't allowed at sign-in. Under Connectors → Models, choose Enable ChatGPT plan usage (or connect an API key).";
    case "stream":
      return "ChatGPT's answer stopped before it finished. Try again.";
    default:
      return `ChatGPT said: ${detail?.trim() || "the request failed"}`;
  }
}

function withDetails(text: string, e: { status: number; code?: string; requestId?: string }): string {
  const bits = [e.code, e.requestId && `request ${e.requestId}`, e.status ? `HTTP ${e.status}` : undefined].filter(Boolean);
  return bits.length ? `${text} (${bits.join(", ")})` : text;
}

/** Build the error from an OpenAI error object (`{code, message, param}`) or a bare `{detail}` admission body. */
export function chatgptErrorFrom(status: number, body: unknown, requestId?: string): ChatGptError {
  const j = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const e = (j.error && typeof j.error === "object" ? j.error : j) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const code = str(e.code) ?? str(e.type);
  const param = str(e.param);
  const detail = str(e.message) ?? str(j.detail) ?? (typeof body === "string" ? body.slice(0, 200) : undefined);
  const kind = chatgptErrorKind(str(e.code), status);
  return new ChatGptError(kind, withDetails(chatgptErrorText(kind, detail, param), { status, code, requestId }), status, str(e.code), param, requestId);
}

/** The HTTP status an in-stream failure stands for (so retries and classification match a real response). */
export function statusForKind(kind: ChatGptErrorKind): number {
  switch (kind) {
    case "usage_limit":
      return 429;
    case "not_eligible":
    case "route":
    case "config":
      return 403;
    case "unavailable":
      return 503;
    case "unsupported":
      return 400;
    case "invalid_user":
    case "signed_out":
      return 401;
    case "plan_disabled":
      return 403;
    case "stream":
      return 502;
    default:
      return 500;
  }
}

/** An error as an HTTP response the AI SDK turns into an APICallError (message, code and param kept). */
export function errorResponse(err: ChatGptError): Response {
  const body = { error: { message: err.message, type: err.kind, code: err.code ?? null, param: err.param ?? null } };
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (err.requestId) headers["x-request-id"] = err.requestId;
  return new Response(JSON.stringify(body), { status: err.status || statusForKind(err.kind), headers });
}

// ---------- request body ----------

export interface RewriteResult {
  body: Record<string, unknown>;
  /** Did the caller (the AI SDK) ask for a stream? False = answer with synthetic JSON. */
  wantsStream: boolean;
}

/**
 * The plan route's rules applied to a Responses body: store false, stream true, no unsupported fields
 * (plus any `learned` ones an earlier unsupported_capability error named), no hosted tools, and
 * system-role input items sent as developer messages.
 */
export function rewriteResponsesBody(raw: Record<string, unknown>, learned: ReadonlySet<string> = new Set()): RewriteResult {
  const wantsStream = raw.stream === true;
  const body: Record<string, unknown> = { ...raw };
  for (const f of CHATGPT_UNSUPPORTED_FIELDS) delete body[f];
  for (const f of learned) if (!ESSENTIAL_FIELDS.has(f)) delete body[f];
  if (Array.isArray(body.input)) {
    body.input = body.input.map((item: unknown) => {
      if (item && typeof item === "object" && (item as { role?: unknown }).role === "system") return { ...(item as object), role: "developer" };
      return item;
    });
  } else if (typeof body.input === "string") {
    body.input = [{ role: "user", content: body.input }];
  }
  if (Array.isArray(body.tools)) {
    const kept = body.tools.filter((t: unknown) => t && typeof t === "object" && CLIENT_TOOL_TYPES.has(String((t as { type?: unknown }).type)));
    if (kept.length) body.tools = kept;
    else delete body.tools;
    const choice = body.tool_choice;
    if (choice && typeof choice === "object" && (choice as { type?: string }).type !== "function" && (choice as { type?: string }).type !== "allowed_tools") delete body.tool_choice;
    if (!kept.length) delete body.tool_choice;
  }
  body.store = false;
  body.stream = true;
  return { body, wantsStream };
}

/** The top-level field an `unsupported_capability` error's `param` points at ("reasoning.summary" → "reasoning"), if it can be dropped. */
export function droppableParam(param: string | undefined): string | undefined {
  if (!param) return undefined;
  const top = param.split(/[.[]/)[0]?.trim();
  return top && !ESSENTIAL_FIELDS.has(top) && top !== "tools" ? top : undefined;
}

// ---------- server-sent events ----------

export interface SseEvent {
  event?: string;
  data: string;
}

/** Split an SSE text into events (`event:` / `data:` lines, blank line between events). */
export function parseSse(text: string): SseEvent[] {
  const out: SseEvent[] = [];
  for (const block of text.replace(/\r\n?/g, "\n").split("\n\n")) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) out.push({ ...(event && { event }), data: data.join("\n") });
  }
  return out;
}

type StreamEvent = { type?: string; response?: Record<string, unknown>; code?: string; message?: string; param?: string; error?: { code?: string; message?: string; param?: string; type?: string } };

function parseEvent(e: SseEvent): StreamEvent | null {
  if (e.data === "[DONE]") return null;
  try {
    return JSON.parse(e.data) as StreamEvent;
  } catch {
    return null;
  }
}

/** A `response.failed` or `error` event as a ChatGptError (status from the code). */
export function streamEventError(ev: StreamEvent, requestId?: string): ChatGptError {
  const inner = ev.type === "response.failed" ? ((ev.response?.error ?? {}) as Record<string, unknown>) : ev.error && typeof ev.error === "object" ? ev.error : ev;
  const code = typeof inner.code === "string" ? inner.code : undefined;
  const kind = chatgptErrorKind(code, 0);
  return chatgptErrorFrom(statusForKind(kind === "other" ? "other" : kind), { error: inner }, requestId);
}

/**
 * The outcome of a whole stream: the final `response` object of `response.completed` (or
 * `response.incomplete`, which the SDK reports as its own finish reason), or the failure.
 */
export function outcomeOfSse(text: string, requestId?: string): { ok: true; response: Record<string, unknown>; completed: boolean } | { ok: false; error: ChatGptError } {
  for (const raw of parseSse(text)) {
    const ev = parseEvent(raw);
    if (!ev) continue;
    if (ev.type === "response.completed" && ev.response) return { ok: true, response: ev.response, completed: true };
    if (ev.type === "response.incomplete" && ev.response) return { ok: true, response: ev.response, completed: false };
    if (ev.type === "response.failed" || ev.type === "error") return { ok: false, error: streamEventError(ev, requestId) };
  }
  return { ok: false, error: new ChatGptError("stream", withDetails(chatgptErrorText("stream"), { status: 502, requestId }), 502, undefined, undefined, requestId) };
}

/**
 * Pass a live event stream through to the AI SDK, reporting its outcome once: `response.completed`
 * = success; `response.failed` / `error` = that failure (their message is replaced with the clear one,
 * the code kept); a stream that ends with neither gets a final `error` event so it never looks complete.
 */
function watchStream(body: ReadableStream<Uint8Array>, requestId: string | undefined, report: (r: ChatGptOutcome) => void): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let done = false;
  const handle = (block: string): string => {
    const [raw] = parseSse(block);
    const ev = raw ? parseEvent(raw) : null;
    if (!ev || done) return `${block}\n\n`;
    if (ev.type === "response.completed" || ev.type === "response.incomplete") {
      done = true;
      report(ev.type === "response.completed" ? { ok: true } : { ok: true, incomplete: true });
      return `${block}\n\n`;
    }
    if (ev.type === "response.failed" || ev.type === "error") {
      done = true;
      const error = streamEventError(ev, requestId);
      report({ ok: false, error });
      const rewritten =
        ev.type === "response.failed"
          ? { ...ev, response: { ...ev.response, error: { ...((ev.response?.error as object) ?? {}), message: error.message } } }
          : ev.error && typeof ev.error === "object"
            ? { ...ev, error: { ...ev.error, message: error.message } }
            : { ...ev, message: error.message };
      return `${raw!.event ? `event: ${raw!.event}\n` : ""}data: ${JSON.stringify(rewritten)}\n\n`;
    }
    return `${block}\n\n`;
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, "\n");
        let i: number;
        while ((i = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          if (block.trim()) controller.enqueue(encoder.encode(handle(block)));
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer.trim()) controller.enqueue(encoder.encode(handle(buffer)));
        if (!done) {
          done = true;
          const error = new ChatGptError("stream", withDetails(chatgptErrorText("stream"), { status: 502, requestId }), 502, undefined, undefined, requestId);
          report({ ok: false, error });
          controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ type: "error", sequence_number: 0, code: "stream_interrupted", message: error.message, param: null })}\n\n`));
        }
      },
    }),
  );
}

// ---------- the fetch the AI SDK uses ----------

export type ChatGptOutcome = { ok: true; incomplete?: boolean } | { ok: false; error: ChatGptError };
type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface ChatGptFetchOptions {
  /** A fresh access token (refreshed when near expiry). Throw a ChatGptError when signed out. */
  accessToken(): Promise<string>;
  /** The network (tests pass a fake). */
  fetch?: FetchFn;
  /** Before each request: a ChatGptError refuses it locally (no network), e.g. while the usage limit pauses background work. */
  admit?(): ChatGptError | null;
  /** Each request's outcome (success clears a usage-limit pause; a limit error sets it). */
  onOutcome?(o: ChatGptOutcome): void;
  /** Fields an earlier unsupported_capability error named; shared across requests of this connection. */
  learned?: Set<string>;
}

const MAX_ERROR_BODY = 64_000;

const urlOf = (input: string | URL | Request): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

/** The fetch for the AI SDK's OpenAI provider on a ChatGPT plan connection (see the file header). */
export function createChatGptFetch(opts: ChatGptFetchOptions): typeof fetch {
  const net: FetchFn = opts.fetch ?? ((u, i) => fetch(u, i));
  const learned = opts.learned ?? new Set<string>();
  const fail = (error: ChatGptError) => {
    opts.onOutcome?.({ ok: false, error });
    return errorResponse(error);
  };

  const run = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    if (!url.startsWith(`${CHATGPT_API_BASE}/`)) throw new Error(`ChatGPT plan requests go only to ${CHATGPT_API_BASE}`);
    const refused = opts.admit?.();
    if (refused) return errorResponse(refused);
    let token: string;
    try {
      token = await opts.accessToken();
    } catch (err) {
      if (err instanceof ChatGptError) return fail(err);
      throw err;
    }
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.delete("openai-organization");
    headers.delete("openai-project");

    // Anything but POST /responses (the model list) goes out as is, with the bearer.
    if (url !== CHATGPT_RESPONSES_URL || (init?.method ?? "GET").toUpperCase() !== "POST" || typeof init?.body !== "string") {
      return net(url, { ...init, headers });
    }
    const original = JSON.parse(init.body) as Record<string, unknown>;
    let attempt = rewriteResponsesBody(original, learned);
    headers.set("accept", "text/event-stream");
    headers.set("content-type", "application/json");

    for (let tries = 0; ; tries++) {
      const res = await net(url, { ...init, headers, body: JSON.stringify(attempt.body) });
      const requestId = res.headers.get("x-request-id") ?? undefined;
      if (!res.ok) {
        const text = (await res.text()).slice(0, MAX_ERROR_BODY);
        let parsed: unknown = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          // a plain-text admission error: kept as the detail
        }
        const error = chatgptErrorFrom(res.status, parsed, requestId);
        // Unsupported capability: drop what error.param names and try once with that different body.
        const drop = error.kind === "unsupported" ? droppableParam(error.param) : undefined;
        if (drop && tries === 0 && drop in attempt.body) {
          learned.add(drop);
          attempt = rewriteResponsesBody(original, learned);
          continue;
        }
        return fail(error);
      }
      if (!res.body) return fail(new ChatGptError("stream", withDetails(chatgptErrorText("stream"), { status: 502, requestId }), 502, undefined, undefined, requestId));
      if (attempt.wantsStream) {
        const out = new Headers(res.headers);
        out.set("content-type", "text/event-stream");
        out.delete("content-length");
        out.delete("content-encoding");
        return new Response(watchStream(res.body, requestId, (o) => opts.onOutcome?.(o)), { status: res.status, headers: out });
      }
      // The SDK asked for JSON: read the stream through its terminal event and answer with that response.
      const outcome = outcomeOfSse(await res.text(), requestId);
      if (!outcome.ok) return fail(outcome.error);
      opts.onOutcome?.(outcome.completed ? { ok: true } : { ok: true, incomplete: true });
      return new Response(JSON.stringify(outcome.response), { status: 200, headers: { "content-type": "application/json", ...(requestId && { "x-request-id": requestId }) } });
    }
  };
  return run as typeof fetch;
}

// ---------- the account's models ----------

const FAST_HINT = /(?:^|[-_.])(?:mini|luna|small|nano|flash|lite|fast)(?:[-_.]|$)/i;

/**
 * GET /v1/models on the plan route: `{models: [{slug, display_name, visibility, …}]}`. Keeps
 * `visibility == "list"` in the server's order, shows `display_name`, uses `slug` as the model id.
 * Plan usage is priced $0 (spend caps don't apply; tokens are still recorded). The first listed model
 * is the recommended main model; the first small one (mini / luna / nano…) the fast one, else main.
 */
export function chatgptModelsFrom(json: unknown): CatalogModel[] {
  const j = (json && typeof json === "object" ? json : {}) as { models?: unknown; data?: unknown };
  const rows = (Array.isArray(j.models) ? j.models : Array.isArray(j.data) ? j.data : []) as Array<Record<string, unknown>>;
  const seen = new Set<string>();
  const out: CatalogModel[] = [];
  for (const m of rows) {
    const slug = typeof m.slug === "string" ? m.slug.trim() : typeof m.id === "string" ? m.id.trim() : "";
    if (!slug || m.visibility !== "list" || seen.has(slug)) continue;
    seen.add(slug);
    const name = typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : slug;
    const ctx = typeof m.context_window === "number" && m.context_window > 0 ? m.context_window : null;
    const modalities = Array.isArray(m.input_modalities) ? (m.input_modalities as unknown[]).map(String) : null;
    out.push({
      id: slug,
      name,
      input: modalities && !modalities.includes("image") ? ["text"] : ["text", "image"],
      reasoning: Boolean(m.supports_reasoning ?? m.reasoning),
      contextWindow: ctx,
      maxOutput: null,
      price: { input: 0, output: 0 },
      plan: true,
    });
  }
  const main = out[0];
  const fast = out.find((m) => m !== main && FAST_HINT.test(m.id));
  return out.map((m) => (m === main ? { ...m, recommended: "main" as const } : m === fast ? { ...m, recommended: "fast" as const } : m));
}

/** Main and fast defaults from a listed set (first listed; first small one, else main). */
export function chatgptDefaults(models: CatalogModel[]): { main: string; fast: string } | null {
  const main = models.find((m) => m.recommended === "main") ?? models[0];
  if (!main) return null;
  return { main: main.id, fast: models.find((m) => m.recommended === "fast")?.id ?? main.id };
}

const KINDS = new Set<string>(["usage_limit", "not_eligible", "unavailable", "unsupported", "invalid_user", "route", "config", "signed_out", "plan_disabled", "stream", "other"]);

/**
 * The ChatGPT plan failure behind an AI SDK error (an APICallError, possibly inside a RetryError or
 * a stream error), from the body `errorResponse` built. Null for anything else.
 */
export function chatgptFailureOf(err: unknown): { kind: ChatGptErrorKind; message: string; code?: string } | null {
  const seen = new Set<unknown>();
  let e: unknown = err;
  while (e && typeof e === "object" && !seen.has(e)) {
    seen.add(e);
    if (e instanceof ChatGptError) return { kind: e.kind, message: e.message, ...(e.code && { code: e.code }) };
    const o = e as { responseBody?: unknown; lastError?: unknown; cause?: unknown; error?: unknown; message?: unknown; code?: unknown; type?: unknown };
    if (typeof o.responseBody === "string") {
      try {
        const j = JSON.parse(o.responseBody) as { error?: { type?: string; message?: string; code?: string | null } };
        if (j.error?.type && KINDS.has(j.error.type) && j.error.message) return { kind: j.error.type as ChatGptErrorKind, message: j.error.message, ...(j.error.code && { code: j.error.code }) };
      } catch {
        // not ours
      }
    }
    // Stream errors carry the (rewritten) OpenAI error object.
    if (typeof o.message === "string" && typeof o.code === "string" && (o.code.startsWith("subscription_sharing_") || o.code.startsWith("chatpass_v2_") || o.code === "stream_interrupted")) {
      return { kind: o.code === "stream_interrupted" ? "stream" : chatgptErrorKind(o.code, 0), message: o.message, code: o.code };
    }
    e = o.lastError ?? o.cause ?? o.error;
  }
  return null;
}
