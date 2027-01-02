/**
 * Model connections, network side: list an account's models, run the tiny check request, and turn a
 * provider's failure into its own reason ("Groq said: 401 Invalid API Key"), secrets redacted.
 *
 * URLs: every hosted provider has a fixed API address (catalog/providers.ts). Only Ollama, the
 * OpenAI-compatible server and the Azure endpoint are user-supplied, as before this page existed:
 * the owner types them, they may be on the local network (Ollama), so they get the same rules as the
 * AI SDK requests that already go there (http(s) only, no redirects followed, a timeout and a size cap).
 */
import { BEDROCK_PROFILE_PREFIX, type CatalogModel, type ClaudeClient, type ModelPrice, type ProviderDef, decorate, findCatalogModel, modelFor, providerOf } from "@steward/brain";
import { APICallError, RetryError, generateText, jsonSchema, tool } from "ai";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Not a general chat model with tools (same idea as the catalog script's filter). */
const SPECIALIST =
  /(?:^|[-_/.:])(?:image|images|imagen|veo|audio|tts|transcribe|whisper|live|realtime|embed(?:ding)?s?|rerank|moderation|safeguard|guard|computer-use|voxtral|search|deep-research|aqa|dall-e|sora|babbage|davinci|instruct-?\d*k?$)(?:[-_/.:]|$)/i;

export class ProviderHttpError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly reason: string,
  ) {
    super(`${status ?? ""} ${reason}`.trim());
  }
}

const LIST_TIMEOUT_MS = 15_000;
const MAX_BODY = 8_000_000;

/** The provider's own reason from an error body (JSON `error.message`, `message`, `detail`…), else the text. */
export function reasonFromBody(body: string): string {
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    const err = j.error;
    const pick = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    if (Array.isArray(j) && j[0] && typeof j[0] === "object") return reasonFromBody(JSON.stringify(j[0]));
    if (err && typeof err === "object") {
      const e = err as Record<string, unknown>;
      return pick(e.message) ?? pick(e.code) ?? pick(e.type) ?? JSON.stringify(e).slice(0, 200);
    }
    return pick(err) ?? pick(j.message) ?? pick(j.detail) ?? pick(j.msg) ?? (Array.isArray(j.errors) ? reasonFromBody(JSON.stringify({ error: j.errors[0] })) : body.slice(0, 200));
  } catch {
    return body.replace(/\s+/g, " ").trim().slice(0, 200) || "no reason given";
  }
}

async function getJson(fetchFn: FetchLike, url: string, headers: Record<string, string>): Promise<unknown> {
  if (!/^https?:\/\//i.test(url)) throw new ProviderHttpError(undefined, "the address must start with http:// or https://");
  let res: Response;
  try {
    res = await fetchFn(url, { headers: { accept: "application/json", ...headers }, redirect: "error", signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    const why = err instanceof Error && err.name === "TimeoutError" ? "no answer within 15 seconds" : (cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err)));
    throw new ProviderHttpError(undefined, `couldn't reach ${new URL(url).host} (${why})`);
  }
  const text = await res.text();
  if (text.length > MAX_BODY) throw new ProviderHttpError(res.status, "the model list is too large");
  if (!res.ok) throw new ProviderHttpError(res.status, reasonFromBody(text));
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderHttpError(res.status, "the model list isn't JSON (is this the right address?)");
  }
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
/** OpenRouter prices are USD per token as strings; "-1" means variable (unknown). */
const perToken = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : undefined;
};

interface Listed {
  id: string;
  name?: string;
  input?: Array<"text" | "image">;
  reasoning?: boolean;
  contextWindow?: number | null;
  maxOutput?: number | null;
  price?: ModelPrice | null;
}

const bearer = (key?: string): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {});

/** The account's models, as the provider lists them (no catalog merge yet). */
export async function listAccountModels(def: ProviderDef, fields: Record<string, string>, fetchFn: FetchLike): Promise<Listed[]> {
  const key = fields.apiKey;
  const base = def.baseUrl?.(fields)?.replace(/\/+$/, "");
  switch (def.id) {
    case "anthropic": {
      const j = (await getJson(fetchFn, "https://api.anthropic.com/v1/models?limit=1000", { "x-api-key": key ?? "", "anthropic-version": "2023-06-01" })) as { data?: Array<{ id: string; display_name?: string }> };
      return (j.data ?? []).map((m) => ({ id: m.id, name: m.display_name, input: ["text", "image"] }));
    }
    case "google": {
      const j = (await getJson(fetchFn, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", { "x-goog-api-key": key ?? "" })) as {
        models?: Array<{ name: string; displayName?: string; inputTokenLimit?: number; outputTokenLimit?: number; supportedGenerationMethods?: string[]; thinking?: boolean }>;
      };
      return (j.models ?? [])
        .filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
        .map((m) => ({ id: m.name.replace(/^models\//, ""), name: m.displayName, input: ["text", "image"] as Array<"text" | "image">, reasoning: Boolean(m.thinking), contextWindow: num(m.inputTokenLimit), maxOutput: num(m.outputTokenLimit) }));
    }
    case "bedrock":
      return listBedrockModels(fields, fetchFn);
    case "openrouter": {
      // The model list is public; /key proves the key works (401 when it doesn't).
      await getJson(fetchFn, "https://openrouter.ai/api/v1/key", bearer(key));
      const j = (await getJson(fetchFn, "https://openrouter.ai/api/v1/models", bearer(key))) as {
        data?: Array<{
          id: string;
          name?: string;
          context_length?: number;
          pricing?: Record<string, string>;
          architecture?: { input_modalities?: string[]; output_modalities?: string[] };
          supported_parameters?: string[];
          top_provider?: { max_completion_tokens?: number };
        }>;
      };
      return (j.data ?? [])
        .filter((m) => (m.supported_parameters ?? []).includes("tools") && (m.architecture?.output_modalities ?? ["text"]).includes("text"))
        .map((m) => {
          const p = m.pricing ?? {};
          const input = perToken(p.prompt);
          const output = perToken(p.completion);
          const cacheRead = perToken(p.input_cache_read);
          const cacheWrite = perToken(p.input_cache_write);
          return {
            id: m.id,
            name: m.name,
            input: (m.architecture?.input_modalities ?? ["text"]).includes("image") ? (["text", "image"] as Array<"text" | "image">) : (["text"] as Array<"text" | "image">),
            reasoning: (m.supported_parameters ?? []).includes("reasoning"),
            contextWindow: num(m.context_length),
            maxOutput: num(m.top_provider?.max_completion_tokens),
            price: input !== undefined && output !== undefined ? { input, output, ...(cacheRead && { cacheRead }), ...(cacheWrite && { cacheWrite }) } : null,
          };
        });
    }
    default: {
      // OpenAI and every OpenAI-compatible API: GET <base>/models.
      if (!base) throw new ProviderHttpError(undefined, "no server address");
      const j = (await getJson(fetchFn, `${base}/models`, bearer(key))) as unknown;
      const rows = (Array.isArray(j) ? j : ((j as { data?: unknown[] }).data ?? [])) as Array<{
        id?: string;
        name?: string;
        type?: string;
        context_length?: number;
        context_window?: number;
        capabilities?: { completion_chat?: boolean; function_calling?: boolean; vision?: boolean };
      }>;
      return rows
        .filter((m) => typeof m.id === "string" && m.id)
        .filter((m) => !m.type || ["chat", "language", "model"].includes(m.type))
        .filter((m) => !m.capabilities || m.capabilities.completion_chat !== false)
        .map((m) => ({
          id: m.id!,
          name: m.name,
          contextWindow: num(m.context_length ?? m.context_window),
          ...(m.capabilities?.vision !== undefined && { input: m.capabilities.vision ? (["text", "image"] as Array<"text" | "image">) : (["text"] as Array<"text" | "image">) }),
        }));
    }
  }
}

/** AWS region names only: the region becomes part of a fixed AWS host name. */
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;
const PROFILE_PAGES = 5;

/**
 * Bedrock's control plane with the Bedrock API key as a bearer token (API keys cover the "Amazon
 * Bedrock" and "Amazon Bedrock Runtime" actions): the text foundation models that can be called
 * on demand by their own id, plus the system-defined inference profiles (global., us., eu.…) whose
 * base model is a text model.
 * https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys-use.html
 */
async function listBedrockModels(fields: Record<string, string>, fetchFn: FetchLike): Promise<Listed[]> {
  const region = fields.region ?? "";
  if (!AWS_REGION.test(region)) throw new ProviderHttpError(undefined, "expected an AWS region like us-east-1");
  if (!fields.apiKey) throw new ProviderHttpError(undefined, "listing models needs a Bedrock API key");
  const host = `https://bedrock.${region}.amazonaws.com`;
  const fm = (await getJson(fetchFn, `${host}/foundation-models?byOutputModality=TEXT`, bearer(fields.apiKey))) as {
    modelSummaries?: Array<{ modelId?: string; modelName?: string; inputModalities?: string[]; outputModalities?: string[]; inferenceTypesSupported?: string[]; modelLifecycle?: { status?: string } }>;
  };
  const text = new Map<string, { name?: string; image: boolean; onDemand: boolean }>();
  for (const m of fm.modelSummaries ?? []) {
    if (!m.modelId || !(m.inputModalities ?? ["TEXT"]).includes("TEXT") || !(m.outputModalities ?? ["TEXT"]).includes("TEXT")) continue;
    text.set(m.modelId, { name: m.modelName, image: (m.inputModalities ?? []).includes("IMAGE"), onDemand: (m.inferenceTypesSupported ?? []).includes("ON_DEMAND") });
  }
  const input = (image: boolean): Array<"text" | "image"> => (image ? ["text", "image"] : ["text"]);
  const out: Listed[] = [...text].filter(([, m]) => m.onDemand).map(([id, m]) => ({ id, name: m.name, input: input(m.image) }));
  let next: string | undefined;
  for (let page = 0; page < PROFILE_PAGES; page++) {
    const q = new URLSearchParams({ maxResults: "1000", type: "SYSTEM_DEFINED", ...(next && { nextToken: next }) });
    const j = (await getJson(fetchFn, `${host}/inference-profiles?${q}`, bearer(fields.apiKey))) as {
      inferenceProfileSummaries?: Array<{ inferenceProfileId?: string; inferenceProfileName?: string; status?: string }>;
      nextToken?: string;
    };
    for (const p of j.inferenceProfileSummaries ?? []) {
      if (!p.inferenceProfileId || (p.status && p.status !== "ACTIVE")) continue;
      const base = text.get(p.inferenceProfileId.replace(BEDROCK_PROFILE_PREFIX, ""));
      if (base) out.push({ id: p.inferenceProfileId, name: p.inferenceProfileName, input: input(base.image) });
    }
    next = j.nextToken;
    if (!next) break;
  }
  return out;
}

/**
 * The connection's model list: the account's models with catalog prices and facts where the catalog
 * knows them (account prices, e.g. OpenRouter's, win), specialist models dropped, recommended first.
 */
export function mergeWithCatalog(def: ProviderDef, listed: Listed[], catalog: CatalogModel[], custom?: ModelPrice | null): CatalogModel[] {
  const seen = new Set<string>();
  const known: CatalogModel[] = [];
  const other: CatalogModel[] = [];
  for (const m of listed) {
    if (seen.has(m.id)) continue;
    const cat = findCatalogModel(def.id, m.id, catalog);
    // Bedrock ids the catalog knows are chat models ("mistral.ministral-3-8b-instruct"); the rest get the filter.
    if (SPECIALIST.test(m.id) && !(def.id === "bedrock" && cat)) continue;
    seen.add(m.id);
    if (cat) {
      // A Bedrock profile priced from another profile of the same model keeps its own name.
      known.push({ ...cat, id: m.id, ...(cat.id !== m.id && m.name && { name: m.name }), ...(m.price && { price: m.price }) });
      continue;
    }
    if (def.id === "openai" && !/^(?:gpt-|o\d|chatgpt-)/.test(m.id)) continue;
    other.push({
      id: m.id,
      name: m.name?.trim() || m.id,
      input: m.input ?? ["text"],
      reasoning: m.reasoning ?? false,
      contextWindow: m.contextWindow ?? null,
      maxOutput: m.maxOutput ?? null,
      price: m.price ?? (def.customPrice ? (custom ?? null) : null),
    });
  }
  const order = new Map(catalog.map((m, i) => [m.id, i]));
  known.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  other.sort((a, b) => a.id.localeCompare(b.id));
  return decorate(def, [...known, ...other]);
}

// ---------- the tiny check request ----------

export interface Failure {
  status?: number;
  reason: string;
  /** Busy for now (rate limit / capacity): not a failure. A 429 for quota or billing is. */
  busy: boolean;
  /** The key was rejected (401): the connection needs reconnecting. */
  auth: boolean;
  timeout: boolean;
}

const QUOTA = /quota|billing|credit|usage limit|usage_limit|insufficient|balance|payment|exceeded your current|limit:\s*0\b|spend(?:ing)? limit|plan limit|out of funds/i;

/** Classify any error from the AI SDK, the Claude SDK or a fetch. */
export function classifyFailure(err: unknown): Failure {
  let e: unknown = err;
  if (RetryError.isInstance(e)) e = e.lastError;
  let status: number | undefined;
  let reason: string;
  if (APICallError.isInstance(e)) {
    status = e.statusCode;
    reason = e.responseBody ? reasonFromBody(e.responseBody) : e.message;
  } else if (e instanceof ProviderHttpError) {
    status = e.status;
    reason = e.reason;
  } else if (e && typeof e === "object" && typeof (e as { status?: unknown }).status === "number") {
    // Claude SDK APIError: status + parsed body.
    const a = e as { status: number; error?: { error?: { message?: string }; message?: string }; message?: string };
    status = a.status;
    reason = a.error?.error?.message ?? a.error?.message ?? String(a.message ?? "").replace(/^\d{3}\s*/, "");
  } else {
    reason = e instanceof Error ? e.message : String(e);
  }
  const timeout = (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) || /aborted|timed? ?out/i.test(reason);
  reason = reason.replace(/\s+/g, " ").trim() || "no reason given";
  return { status, reason, busy: (status === 429 && !QUOTA.test(reason)) || status === 529, auth: status === 401, timeout };
}

/** "Groq said: 401 Invalid API Key", with every secret value replaced and capped. `reconnect` replaces the "add the key again" hint ("" = none). */
export function failureText(label: string, f: Failure, secrets: string[], reconnect = ". Reconnect: add the key again."): string {
  let text = f.timeout ? `${label} didn't answer within 20 seconds` : `${label} said: ${f.status ? `${f.status} ` : ""}${f.reason}`;
  for (const s of secrets) if (s && s.length >= 6) text = text.split(s).join("[redacted]");
  // Anything that still looks like a key.
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]{8,}/g, "$1…").replace(/\b(AIza[0-9A-Za-z_-]{4})[0-9A-Za-z_-]{20,}/g, "$1…");
  // Anything JWT-shaped (OAuth tokens).
  text = text.replace(/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/g, "[redacted]");
  if (f.auth) text += reconnect;
  return text.length > 400 ? `${text.slice(0, 399)}…` : text;
}

/** A tool the check offers (never needed): Bedrock models without tool use fail the check instead of the first chat. */
const PROBE_TOOLS = { steward_check: tool({ description: "Not needed for this reply.", inputSchema: jsonSchema<Record<string, never>>({ type: "object", properties: {} }) }) };
const NO_TOOLS = /tool ?(?:use|config|choice)|tools? (?:is|are) not supported|doesn'?t support tool|does not support tool/i;

/** One tiny real request to one model (the main model of `client`). Throws the provider's error. */
export async function probeModel(client: ClaudeClient, signal: AbortSignal): Promise<void> {
  if (client.ai) {
    const bedrock = providerOf(client).kind === "bedrock";
    try {
      await generateText({ model: client.ai.model("main"), prompt: "Reply with: ok", maxOutputTokens: 16, maxRetries: 0, abortSignal: signal, ...(bedrock && { tools: PROBE_TOOLS }) });
    } catch (err) {
      const f = classifyFailure(err);
      if (bedrock && f.status === 400 && NO_TOOLS.test(f.reason)) throw new ProviderHttpError(400, `${f.reason} (Steward needs a model that supports tool use; choose another)`);
      throw err;
    }
    return;
  }
  const model = client.claudeModels?.main;
  if (!model) throw new Error("no model selected");
  await client.beta.messages.create({ model: modelFor(client, model), max_tokens: 16, messages: [{ role: "user", content: "Reply with: ok" }] }, { signal, maxRetries: 0 });
}
