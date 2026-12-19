/**
 * Embedding providers for semantic memory. The models and prices live in the catalog
 * (packages/brain/src/catalog/embeddings.ts); this file only speaks each provider's API.
 *
 * - bedrock: Titan Text v2 or Cohere on Bedrock in your own AWS account (same trust boundary as Claude on Bedrock)
 * - voyage, openai, google, mistral, cohere, jina, fireworks: their fixed public APIs (note text is sent to them)
 * - ollama, openai-compatible: a server you run (OpenAI-style /embeddings)
 *
 * The URLs are fixed per provider; only Ollama / your own server take a base URL, which the owner
 * sets in the dashboard (same as the chat model's base URL). Keys resolve per request: the section's
 * own key, else the KeySource (a model connection's key). Every call reports its token use so cost
 * lands in usage (routes `embeddings` for indexing, `embeddings_query` for searches).
 */
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import { fromIni } from "@aws-sdk/credential-providers";
import { EMBEDDING_PROVIDERS, type EmbeddingModelInfo, type EmbeddingProviderId, embeddingModel, embeddingProvider } from "@steward/brain";
import type { Embedder } from "@steward/core";
import { type KeySource, type ResolvedAuth, noKeySource, resolveAuth } from "./key-source.ts";

export type EmbeddingsProvider = "auto" | EmbeddingProviderId | "off";
export const EMBEDDINGS_PROVIDER_IDS = ["auto", ...EMBEDDING_PROVIDERS.map((p) => p.id), "off"] as const;

export interface AwsAuth {
  region: string;
  profile?: string;
  /** Bedrock API key (bearer token); takes precedence. */
  apiKey?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

/** Per-provider own keys from the `embeddings` section. */
export type EmbeddingKeys = Partial<Record<EmbeddingProviderId, string>>;

export interface EmbeddingUsage {
  model: string;
  purpose: "document" | "query";
  tokens: number;
  costUsd: number;
}

/** An embedder plus what the dashboard and the cost meter need to know about it. */
export interface BuiltEmbedder extends Embedder {
  provider: EmbeddingProviderId;
  /** The provider's model id (e.g. text-embedding-3-small). */
  modelId: string;
  label: string;
  pricePerMTokens: number;
  info?: EmbeddingModelInfo;
  /** Resolve the key now (status checks). */
  auth(): Promise<ResolvedAuth>;
}

type FetchFn = typeof fetch;
type Raw = { vectors: number[][]; tokens?: number };
/** Bedrock InvokeModel (injectable for tests). */
export type BedrockInvoke = (modelId: string, body: unknown, auth: ResolvedAuth) => Promise<unknown>;

const FIXED_URL: Partial<Record<EmbeddingProviderId, string>> = {
  openai: "https://api.openai.com/v1",
  mistral: "https://api.mistral.ai/v1",
  jina: "https://api.jina.ai/v1",
  fireworks: "https://api.fireworks.ai/inference/v1",
};

const PROVIDER_NAME = (p: EmbeddingProviderId) => embeddingProvider(p)?.label ?? p;

async function postJson(f: FetchFn, url: string, headers: Record<string, string>, body: unknown, who: string): Promise<unknown> {
  const res = await f(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${who} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

const l2 = (v: number[]) => {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};

/** OpenAI-style POST {base}/embeddings: OpenAI, Mistral, Jina, Fireworks, Ollama, your own server. */
function openAiStyle(f: FetchFn, provider: EmbeddingProviderId, modelId: string, info: EmbeddingModelInfo | undefined) {
  return async (texts: string[], purpose: "document" | "query", auth: ResolvedAuth): Promise<Raw> => {
    const base = (FIXED_URL[provider] ?? auth.baseUrl ?? "").replace(/\/+$/, "");
    if (!base) throw new Error(`${PROVIDER_NAME(provider)} embeddings need the server URL`);
    const sized = info && info.dimsVia !== "native";
    const body: Record<string, unknown> = { model: modelId, input: texts, encoding_format: "float" };
    if (sized) body[provider === "mistral" ? "output_dimension" : "dimensions"] = info.dims;
    if (provider === "jina") body.task = purpose === "query" ? "retrieval.query" : "retrieval.passage";
    const headers: Record<string, string> = auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {};
    const out: Raw = { vectors: [], tokens: 0 };
    // OpenAI accepts 2048 inputs per call; others less. 64 keeps every provider happy.
    for (const part of chunks(texts, 64)) {
      const data = (await postJson(f, `${base}/embeddings`, headers, { ...body, input: part }, PROVIDER_NAME(provider))) as {
        data: Array<{ index: number; embedding: number[] }>;
        usage?: { total_tokens?: number; prompt_tokens?: number };
      };
      out.vectors.push(...[...data.data].sort((a, b) => a.index - b.index).map((d) => d.embedding));
      const t = data.usage?.total_tokens ?? data.usage?.prompt_tokens;
      out.tokens = t === undefined || out.tokens === undefined ? undefined : out.tokens + t;
    }
    return out;
  };
}

function voyage(f: FetchFn, modelId: string, info: EmbeddingModelInfo | undefined) {
  return async (texts: string[], purpose: "document" | "query", auth: ResolvedAuth): Promise<Raw> => {
    const out: Raw = { vectors: [], tokens: 0 };
    for (const part of chunks(texts, 128)) {
      const body: Record<string, unknown> = { input: part, model: modelId, input_type: purpose };
      if (!info || info.dimsVia !== "native") body.output_dimension = info?.dims ?? 512;
      const data = (await postJson(f, "https://api.voyageai.com/v1/embeddings", { authorization: `Bearer ${auth.apiKey}` }, body, "Voyage")) as {
        data: Array<{ index: number; embedding: number[] }>;
        usage?: { total_tokens?: number };
      };
      out.vectors.push(...[...data.data].sort((a, b) => a.index - b.index).map((d) => d.embedding));
      out.tokens = data.usage?.total_tokens === undefined || out.tokens === undefined ? undefined : out.tokens + data.usage.total_tokens;
    }
    return out;
  };
}

function gemini(f: FetchFn, modelId: string, info: EmbeddingModelInfo | undefined) {
  return async (texts: string[], purpose: "document" | "query", auth: ResolvedAuth): Promise<Raw> => {
    const out: Raw = { vectors: [] };
    // gemini-embedding-2 has no taskType: the catalog's text prefix carries the task instead.
    const taskType = info?.prefix ? undefined : purpose === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT";
    for (const part of chunks(texts, 100)) {
      const data = (await postJson(
        f,
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:batchEmbedContents`,
        { "x-goog-api-key": auth.apiKey ?? "" },
        { requests: part.map((text) => ({ model: `models/${modelId}`, content: { parts: [{ text }] }, ...(taskType && { taskType }), outputDimensionality: info?.dims ?? 512 })) },
        "Gemini",
      )) as { embeddings: Array<{ values: number[] }> };
      out.vectors.push(...data.embeddings.map((e) => e.values));
    }
    return out;
  };
}

function cohere(f: FetchFn, modelId: string, info: EmbeddingModelInfo | undefined) {
  return async (texts: string[], purpose: "document" | "query", auth: ResolvedAuth): Promise<Raw> => {
    const out: Raw = { vectors: [], tokens: 0 };
    for (const part of chunks(texts, 96)) {
      const body: Record<string, unknown> = { model: modelId, texts: part, input_type: purpose === "query" ? "search_query" : "search_document", embedding_types: ["float"], truncate: "END" };
      if (info && info.dimsVia !== "native") body.output_dimension = info.dims;
      const data = (await postJson(f, "https://api.cohere.com/v2/embed", { authorization: `Bearer ${auth.apiKey}` }, body, "Cohere")) as {
        embeddings: { float: number[][] };
        meta?: { billed_units?: { input_tokens?: number } };
      };
      out.vectors.push(...data.embeddings.float);
      const t = data.meta?.billed_units?.input_tokens;
      out.tokens = t === undefined || out.tokens === undefined ? undefined : out.tokens + t;
    }
    return out;
  };
}

/** Real Bedrock client: the AI model's AWS settings, else a Bedrock API key from a connection, else the default AWS chain. */
export function bedrockInvoker(aws: Omit<AwsAuth, "region">, region: string): BedrockInvoke {
  const clients = new Map<string, BedrockRuntimeClient>();
  return async (modelId, body, auth) => {
    const bearer = aws.apiKey ?? auth.apiKey;
    const cacheKey = bearer ?? "";
    let client = clients.get(cacheKey);
    if (!client) {
      client = new BedrockRuntimeClient({
        region,
        ...(bearer
          ? { token: async () => ({ token: bearer }), authSchemePreference: ["httpBearerAuth"] }
          : aws.accessKeyId && aws.secretAccessKey
            ? { credentials: { accessKeyId: aws.accessKeyId, secretAccessKey: aws.secretAccessKey } }
            : aws.profile
              ? { credentials: fromIni({ profile: aws.profile }) }
              : {}),
      });
      clients.set(cacheKey, client);
    }
    const res = await client.send(new InvokeModelCommand({ modelId, contentType: "application/json", accept: "application/json", body: JSON.stringify(body) }));
    return JSON.parse(new TextDecoder().decode(res.body)) as unknown;
  };
}

function bedrock(invoke: BedrockInvoke, modelId: string, info: EmbeddingModelInfo | undefined) {
  if (modelId.startsWith("cohere.")) {
    return async (texts: string[], purpose: "document" | "query", auth: ResolvedAuth): Promise<Raw> => {
      const vectors: number[][] = [];
      for (const part of chunks(texts, 96)) {
        const body: Record<string, unknown> = { texts: part, input_type: purpose === "query" ? "search_query" : "search_document", embedding_types: ["float"] };
        if (info && info.dimsVia !== "native") body.output_dimension = info.dims;
        const data = (await invoke(modelId, body, auth)) as { embeddings: number[][] | { float: number[][] } };
        vectors.push(...(Array.isArray(data.embeddings) ? data.embeddings : data.embeddings.float));
      }
      return { vectors };
    };
  }
  // Titan v2 embeds one text per call: small concurrency keeps it quick without throttling.
  return async (texts: string[], _purpose: "document" | "query", auth: ResolvedAuth): Promise<Raw> => {
    const vectors: number[][] = [];
    let tokens: number | undefined = 0;
    for (const part of chunks(texts, 4)) {
      const batch = await Promise.all(
        part.map(async (inputText) => (await invoke(modelId, { inputText, dimensions: info?.dims ?? 512, normalize: true }, auth)) as { embedding: number[]; inputTextTokenCount?: number }),
      );
      for (const b of batch) {
        vectors.push(b.embedding);
        tokens = b.inputTextTokenCount === undefined || tokens === undefined ? undefined : tokens + b.inputTextTokenCount;
      }
    }
    return { vectors, tokens };
  };
}

/** What `createEmbedder` needs, resolved from the `embeddings` and `claude` sections. */
export interface EmbedderConfig {
  provider: EmbeddingsProvider;
  /** Catalog model id; empty = the provider's default. */
  model?: string;
  keys?: EmbeddingKeys;
  /** Ollama / your own server. */
  baseUrl?: string;
  /** Overrides the catalog price (USD per 1M tokens); needed for models outside the catalog. */
  pricePerMTokens?: number;
  /** The chat provider: "auto" embeddings use Titan only when it is Bedrock. */
  claudeProvider: string;
  /** AWS settings of the AI model connection; `region` may be overridden for embeddings. */
  aws: Omit<AwsAuth, "region"> & { region?: string };
  /** A model connection's key when the section's own key is empty. */
  keySource?: KeySource;
  /** Cost reporting (recordUsage). */
  onUsage?: (u: EmbeddingUsage) => Promise<void> | void;
  fetch?: FetchFn;
  bedrockInvoke?: BedrockInvoke;
}

/** The legacy "auto" choice, unchanged: Titan when the chat runs on Bedrock, else Voyage if its key is set, else off. */
export function autoProvider(cfg: Pick<EmbedderConfig, "claudeProvider" | "keys">): EmbeddingProviderId | "off" {
  return cfg.claudeProvider === "bedrock" ? "bedrock" : cfg.keys?.voyage ? "voyage" : "off";
}

/** Fit a vector to the catalog size: Matryoshka truncation where the model allows it, normalised when needed. */
function shape(v: number[], info: EmbeddingModelInfo | undefined): number[] {
  if (!info) return v;
  let out = v;
  if (out.length > info.dims && info.dimsVia !== "native") out = out.slice(0, info.dims);
  if (out.length !== info.dims) throw new Error(`${info.id} returned ${v.length} dims, expected ${info.dims}`);
  return info.normalize || out !== v ? l2(out) : out;
}

/** Build the embedder from resolved settings (dashboard or env). Throws with a readable reason when misconfigured. */
export function createEmbedder(cfg: EmbedderConfig): BuiltEmbedder | null {
  const kind = cfg.provider === "auto" ? autoProvider(cfg) : cfg.provider;
  if (kind === "off") return null;
  const provider = embeddingProvider(kind);
  if (!provider) throw new Error(`Unknown embeddings provider ${kind}`);
  const modelId = (cfg.model?.trim() || provider.defaultModel).trim();
  if (!modelId) throw new Error(`Choose the embedding model your ${provider.label} serves`);
  const info = embeddingModel(kind, modelId);
  if (!info && !provider.openModelList) throw new Error(`${modelId} isn't a ${provider.label} embedding model Steward knows; pick one from the list`);
  const baseUrl = cfg.baseUrl || provider.defaultBaseUrl;
  if (provider.needsBaseUrl && !baseUrl) throw new Error(`${provider.label} embeddings need the server URL`);
  const f = cfg.fetch ?? fetch;
  const keys = cfg.keySource ?? noKeySource;

  let call: (texts: string[], purpose: "document" | "query", auth: ResolvedAuth) => Promise<Raw>;
  if (kind === "bedrock") {
    if (!cfg.aws.region) throw new Error("Bedrock embeddings need an AWS region (Connectors → AI model, or the embeddings AWS region)");
    call = bedrock(cfg.bedrockInvoke ?? bedrockInvoker(cfg.aws, cfg.aws.region), modelId, info);
  } else if (kind === "voyage") call = voyage(f, modelId, info);
  else if (kind === "google") call = gemini(f, modelId, info);
  else if (kind === "cohere") call = cohere(f, modelId, info);
  else call = openAiStyle(f, kind, modelId, info);

  // Stored model ids keep the original format so existing vectors stay valid: provider:model:dims.
  const model = info ? `${kind}:${modelId}:${info.dims}` : `${kind}:${modelId}`;
  const pricePerMTokens = cfg.pricePerMTokens ?? info?.pricePerMTokens ?? 0;
  const auth = () => resolveAuth(kind, { apiKey: cfg.keys?.[kind], baseUrl: provider.needsBaseUrl ? baseUrl : undefined }, keys);
  return {
    model,
    ...(info && { dims: info.dims }),
    provider: kind,
    modelId,
    label: `${provider.label} · ${info?.label ?? modelId}`,
    pricePerMTokens,
    info,
    auth,
    async embed(texts, purpose) {
      const a = await auth();
      if (provider.needsKey && !a.apiKey) throw new Error(`Add a ${provider.label} API key for embeddings, or connect ${provider.label} as a model provider`);
      const prefix = info?.prefix?.[purpose] ?? "";
      const raw = await call(
        texts.map((t) => prefix + t),
        purpose,
        a,
      );
      if (raw.vectors.length !== texts.length) throw new Error(`${provider.label} returned ${raw.vectors.length} vectors for ${texts.length} texts`);
      const tokens = raw.tokens ?? Math.ceil(texts.reduce((n, t) => n + prefix.length + t.length, 0) / 4);
      await cfg.onUsage?.({ model: modelId, purpose, tokens, costUsd: (tokens / 1e6) * pricePerMTokens });
      return raw.vectors.map((v) => shape(v, info));
    },
  };
}
