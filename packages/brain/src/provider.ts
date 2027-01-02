/**
 * Where the model runs. Two Claude paths through the Claude SDK: the Claude API (Anthropic) and
 * Amazon Bedrock (the SDK's official AnthropicBedrockMantle client: same Messages API, your AWS
 * credentials and credits).
 *
 * Amazon Bedrock takes one Bedrock API key (bearer token) and a region. When the main and fast models
 * are both Claude (`bedrockOnClaudeSdk`), it runs on the Claude SDK as above (prompt caching, effort);
 * any other selection (GPT-OSS, Llama, Nova, Mistral, DeepSeek, Qwen… or Claude mixed with one of
 * them) runs every tier through the AI SDK's Converse API (`@ai-sdk/amazon-bedrock`), like the
 * providers below.
 *
 * Every Claude call goes through `modelFor` / `extrasFor` so platform differences live here:
 *   - Bedrock model ids take an "anthropic." prefix
 *   - server-side refusal fallbacks are Claude-API only (Steward already handles a refusal reply)
 *   - the web_search server tool is not offered on Bedrock (only learning recommendations use it)
 * Feature support: see the claude-api skill's platform-availability table.
 *
 * Every other provider in the catalog (catalog/providers.ts: OpenAI, Gemini, OpenRouter, Groq,
 * DeepSeek, Mistral, xAI, Together, Fireworks, Cerebras, Moonshot, Z.AI, MiniMax, NVIDIA, Hugging
 * Face, Vercel, Vertex, Azure, Cloudflare, Baseten, Ollama, any OpenAI-compatible server) runs
 * through the Vercel AI SDK: the client then carries an `ai` backend and the call paths (`structured`
 * in llm.ts, `respond` in agent.ts) use it instead of the Claude SDK. Claude-only features (prompt
 * caching, effort, refusal fallbacks, web search) don't apply there.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { BetaCacheControlEphemeral } from "@anthropic-ai/sdk/resources/beta/messages";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { type LanguageModel, defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import { CHATGPT_API_BASE } from "./chatgpt.ts";
import { type ModelPrice, bedrockBaseId, catalogPrice, priceCost, providerDef } from "./catalog/providers.ts";
import { FALLBACK_BETA, type Route, UNKNOWN_PRICE, hasServerFallback } from "./models.ts";

export const CLAUDE_KINDS = ["anthropic", "bedrock"] as const;
/** The original non-Claude kinds (kept for old configs); any catalog provider id works now. */
export const AI_SDK_KINDS = ["openai", "google", "openrouter", "ollama", "openai-compatible"] as const;
export type AiSdkKind = (typeof AI_SDK_KINDS)[number];
/** A catalog provider id (catalog/providers.ts PROVIDER_DEFS). */
export type ProviderKind = string;
export const isClaudeKind = (kind: string): boolean => kind === "anthropic" || kind === "bedrock";

/** A Claude model id on Bedrock: "anthropic.claude-…" with or without a region prefix, a bare "claude-…", or such a profile's ARN. */
export const isBedrockClaudeModel = (id: string): boolean => bedrockBaseId(id.startsWith("arn:") ? (id.split("/").pop() ?? "") : id).startsWith("anthropic.claude");

/** Bedrock runs on the Claude SDK only when both models are Claude; otherwise everything goes through Converse. */
export const bedrockOnClaudeSdk = (main: string | undefined, fast: string | undefined): boolean =>
  !main || (isBedrockClaudeModel(main) && (!fast || isBedrockClaudeModel(fast)));

/** True when this provider and models run on the Claude SDK (Claude API, or Bedrock with Claude models). */
export const runsOnClaudeSdk = (kind: string, main?: string, fast?: string): boolean => kind === "anthropic" || (kind === "bedrock" && bedrockOnClaudeSdk(main, fast));

export interface ProviderInfo {
  kind: ProviderKind;
  label: string;
  webSearch: boolean;
  serverFallbacks: boolean;
  /**
   * 1-hour cache TTL and top-level automatic caching on the chat request. Off (absent) = explicit
   * 5-minute markers only. On for the Claude API; off on Bedrock until verified on a live account.
   */
  extendedCache?: boolean;
  /**
   * Server-side tool search with `defer_loading` (tool-search.ts), used only when the dashboard
   * toggle is on. Claude API only for now: the docs list Bedrock as supported, but it is unverified
   * on a live account (same policy as `extendedCache`).
   */
  toolSearch?: boolean;
  /** False when the configured (non-Claude) model can't take images. Absent = it can. */
  vision?: boolean;
}

/** A non-Claude model behind the Vercel AI SDK. */
export interface AiBackend {
  model(tier: "main" | "fast"): LanguageModel;
  modelIds: { main: string; fast: string };
  /**
   * USD per million tokens per tier, from the catalog / account list (or a custom price for local
   * and unknown models), so the spend caps keep working. null = unknown: priced conservatively.
   */
  prices: { main: ModelPrice | null; fast: ModelPrice | null };
}

/** The slice of the SDK Steward uses; both the Anthropic and Bedrock clients satisfy it. */
export interface ClaudeClient {
  beta: Pick<Anthropic["beta"], "messages">;
  /** Absent = Claude API (keeps tests and fakes simple). */
  provider?: ProviderInfo;
  /** Present for non-Claude providers: calls go through the AI SDK instead of `beta`. */
  ai?: AiBackend;
  /**
   * Claude providers: the selected main (chat) and fast models. Fast-tier routes (classify,
   * heartbeat, app trust, decisions) use `fast`; absent = the route's own model.
   */
  claudeModels?: { main: string; fast: string };
}

export interface ProviderConfig {
  kind: ProviderKind;
  /** Bedrock: AWS region (else AWS_REGION / AWS_DEFAULT_REGION). */
  awsRegion?: string;
  /** Bedrock: named AWS profile (else env credentials / Bedrock API key / default chain). */
  awsProfile?: string;
  /** Claude API key (else ANTHROPIC_API_KEY / `ant auth login`). */
  anthropicApiKey?: string;
  /** Bedrock API key (bearer token). Takes precedence over AWS credentials. */
  bedrockApiKey?: string;
  /** Bedrock: explicit AWS access key pair (connections migrated from the old `claude` section). */
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
  /** Main and fast model ids (Claude: chat + fast-tier routes; others: every route by tier). */
  model?: string;
  fastModel?: string;
  /** Non-Claude providers: API key and, for local / custom servers, the base URL. */
  apiKey?: string;
  baseUrl?: string;
  /** Other provider fields (region, endpoint, deployment, account / gateway id…). */
  fields?: Record<string, string>;
  /** Prices per tier (from the account list or catalog). Absent: looked up in the bundled catalog. */
  prices?: { main?: ModelPrice | null; fast?: ModelPrice | null };
  /** Custom price for models the catalog doesn't know (local / custom servers). */
  customPrice?: ModelPrice | null;
  /** Legacy: user-entered prices (old `claude` config section). */
  inputPricePerM?: number;
  outputPricePerM?: number;
  /** Non-Claude providers: false when the model can't take images (photos then get a clear reply). */
  vision?: boolean;
  /** Display label of the connection (e.g. "Groq"). */
  label?: string;
  /**
   * ChatGPT plan connections: the fetch that adds the fresh OAuth access token and applies the plan
   * route's rules (chatgpt.ts `createChatGptFetch`, built by the server per connection).
   */
  fetch?: typeof fetch;
}

/** The AI SDK provider for a non-Claude kind. */
function aiProvider(cfg: ProviderConfig): (id: string) => LanguageModel {
  const def = providerDef(cfg.kind);
  if (!def) throw new Error(`Unknown model provider "${cfg.kind}"`);
  const fields: Record<string, string> = { ...(cfg.fields ?? {}), ...(cfg.apiKey && { apiKey: cfg.apiKey }), ...(cfg.baseUrl && { baseUrl: cfg.baseUrl }) };
  const baseURL = def.baseUrl?.(fields);
  const wire = (id: string) => def.wireModel?.(id, fields) ?? id;
  switch (def.runtime) {
    case "openai": {
      const p = createOpenAI({ ...(cfg.apiKey && { apiKey: cfg.apiKey }), ...(baseURL && fields.region && fields.region !== "global" && { baseURL }) });
      return (id) => p(wire(id));
    }
    case "google": {
      const p = createGoogleGenerativeAI({ ...(cfg.apiKey && { apiKey: cfg.apiKey }), ...(cfg.kind !== "google" && baseURL && { baseURL }) });
      return (id) => p(wire(id));
    }
    case "compat": {
      if (!baseURL) throw new Error(`${def.label} needs ${def.fields.some((f) => f.key === "baseUrl") ? "a base URL" : "its account details"}`);
      const headers = def.headers?.(fields);
      const p = createOpenAICompatible({
        name: cfg.kind,
        baseURL,
        // Azure / Cloudflare AI Gateway authenticate with their own header instead of a bearer token.
        ...(cfg.apiKey && !headers && { apiKey: cfg.apiKey }),
        ...(headers && { headers }),
        includeUsage: true,
        supportsStructuredOutputs: def.structuredOutputs !== false,
      });
      return (id) => p(wire(id));
    }
    case "chatgpt": {
      // The owner's ChatGPT plan: the Responses API at api.openai.com with the OAuth access token,
      // which `cfg.fetch` adds per request (the placeholder key below is never sent). `store: false`
      // here too, so the SDK replays earlier items in full (no item references) and asks for encrypted
      // reasoning on reasoning models; system messages go as developer messages.
      if (!cfg.fetch) throw new Error("ChatGPT needs Continue with ChatGPT first");
      const p = createOpenAI({ apiKey: "chatgpt-plan", baseURL: CHATGPT_API_BASE, fetch: cfg.fetch });
      const settings = defaultSettingsMiddleware({ settings: { providerOptions: { openai: { store: false, systemMessageMode: "developer" } } } });
      return (id) => wrapLanguageModel({ model: p.responses(id), middleware: settings });
    }
    case "bedrock": {
      // The Converse API. Auth: the Bedrock API key (bearer); else an access key pair (migrated
      // connections); else AWS_BEARER_TOKEN_BEDROCK or the AWS credential chain (env, profile, role).
      const p = createAmazonBedrock({
        region: bedrockRegion(cfg),
        ...(cfg.bedrockApiKey
          ? { apiKey: cfg.bedrockApiKey }
          : cfg.awsAccessKeyId && cfg.awsSecretAccessKey
            ? { accessKeyId: cfg.awsAccessKeyId, secretAccessKey: cfg.awsSecretAccessKey }
            : { credentialProvider: awsCredentialChain(cfg.awsProfile) }),
      });
      // Bare Claude ids (old selections) need their vendor prefix on the wire.
      return (id) => p(id.startsWith("claude-") ? `anthropic.${id}` : id);
    }
    default:
      throw new Error(`${def.label} runs through the Claude SDK`);
  }
}

function bedrockRegion(cfg: ProviderConfig): string {
  const region = cfg.awsRegion ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (!region) throw new Error("Amazon Bedrock needs a region: set AWS_REGION (e.g. us-east-1).");
  return region;
}

/** The AWS SDK's default credential chain (env, profile, instance role), loaded only when used. */
function awsCredentialChain(profile: string | undefined) {
  return async () => {
    const { fromNodeProviderChain } = await import("@aws-sdk/credential-providers");
    const c = await fromNodeProviderChain(profile ? { profile } : {})();
    return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, ...(c.sessionToken && { sessionToken: c.sessionToken }) };
  };
}

/** A model's price for spend accounting: explicit, else account/catalog, else the custom price. */
function priceOf(cfg: ProviderConfig, id: string, explicit: ModelPrice | null | undefined): ModelPrice | null {
  if (explicit !== undefined && explicit !== null) return explicit;
  const listed = catalogPrice(cfg.kind, id);
  if (listed) return listed;
  if (cfg.customPrice) return cfg.customPrice;
  if (cfg.inputPricePerM !== undefined || cfg.outputPricePerM !== undefined) return { input: cfg.inputPricePerM ?? 0, output: cfg.outputPricePerM ?? 0 };
  // Local servers default to free; hosted unknown models stay null (priced conservatively).
  return providerDef(cfg.kind)?.customPrice ? { input: 0, output: 0 } : null;
}

function aiClient(cfg: ProviderConfig): ClaudeClient {
  const def = providerDef(cfg.kind);
  const label = cfg.label ?? def?.label ?? cfg.kind;
  if (!cfg.model) throw new Error(`${label} needs a model id`);
  const make = aiProvider(cfg);
  const ids = { main: cfg.model, fast: cfg.fastModel || cfg.model };
  const models = { main: make(ids.main), fast: ids.fast === ids.main ? undefined : make(ids.fast) };
  return {
    beta: {
      get messages(): never {
        throw new FeatureUnavailableError(`This step needs Claude; the current provider is ${label}.`);
      },
    },
    provider: { kind: cfg.kind, label: `${label} · ${ids.main}`, webSearch: false, serverFallbacks: false, ...(cfg.vision === false && { vision: false }) },
    ai: {
      model: (tier) => (tier === "fast" && models.fast ? models.fast : models.main),
      modelIds: ids,
      prices: { main: priceOf(cfg, ids.main, cfg.prices?.main), fast: priceOf(cfg, ids.fast, cfg.prices?.fast) },
    },
  };
}

/** Which configured model a route uses on a non-Claude provider. */
export const tierOf = (route: Route): "main" | "fast" => route.tier ?? "main";

/** The Claude model a route runs on: fast-tier routes use the selected fast model. */
export function routeModel(client: ClaudeClient, route: Route): string {
  return route.tier === "fast" && client.claudeModels?.fast ? client.claudeModels.fast : route.model;
}

/** Cost of a non-Claude call at the model's catalog / account / custom price (unknown = conservative). */
export function aiCostUsd(ai: AiBackend, tier: "main" | "fast", u: { input: number; output: number; cacheRead?: number }): number {
  const price = ai.prices[tier] ?? UNKNOWN_PRICE;
  const cacheRead = Math.min(u.cacheRead ?? 0, u.input);
  // The AI SDK's inputTokens include cached reads: bill those at the cache-read rate.
  return priceCost(price, { input: u.input - cacheRead, output: u.output, cacheRead });
}

const ANTHROPIC: ProviderInfo = { kind: "anthropic", label: "Claude API", webSearch: true, serverFallbacks: true, extendedCache: true, toolSearch: true };

export function createClaudeClient(cfg: ProviderConfig): ClaudeClient {
  if (!isClaudeKind(cfg.kind)) return aiClient(cfg);
  const claudeModels = cfg.model ? { main: cfg.model, fast: cfg.fastModel || cfg.model } : undefined;
  if (cfg.kind === "bedrock") {
    const region = bedrockRegion(cfg);
    // Any non-Claude model in the selection: every tier through the Converse API.
    if (!bedrockOnClaudeSdk(cfg.model, cfg.fastModel)) return aiClient({ ...cfg, label: cfg.label ?? `Amazon Bedrock (${region})` });
    const inner = new AnthropicBedrockMantle({
      awsRegion: region,
      ...(cfg.bedrockApiKey
        ? { apiKey: cfg.bedrockApiKey }
        : cfg.awsAccessKeyId && cfg.awsSecretAccessKey
          ? { awsAccessKey: cfg.awsAccessKeyId, awsSecretAccessKey: cfg.awsSecretAccessKey }
          : cfg.awsProfile
            ? { awsProfile: cfg.awsProfile }
            : {}),
    });
    return {
      beta: inner.beta,
      provider: { kind: "bedrock", label: `Amazon Bedrock (${region})`, webSearch: false, serverFallbacks: false },
      ...(claudeModels && { claudeModels }),
    };
  }
  const inner = new Anthropic(cfg.anthropicApiKey ? { apiKey: cfg.anthropicApiKey } : {});
  return { beta: inner.beta, provider: ANTHROPIC, ...(claudeModels && { claudeModels }) };
}

/** A client that explains why Claude isn't available (bad or missing configuration) when used. */
export function unavailableClient(reason: string): ClaudeClient {
  return {
    beta: {
      get messages(): never {
        throw new FeatureUnavailableError(`No AI model is ready: ${reason}. Fix it under Connectors → Models.`);
      },
    },
    provider: { ...ANTHROPIC, label: "Not configured" },
  };
}

/** A stable client object whose target can be swapped at runtime (dashboard config changes). */
export function swappableClient(current: () => ClaudeClient): ClaudeClient {
  return {
    get beta() {
      return current().beta;
    },
    get provider() {
      return current().provider;
    },
    get ai() {
      return current().ai;
    },
    get claudeModels() {
      return current().claudeModels;
    },
  };
}

export const providerOf = (client: ClaudeClient): ProviderInfo => client.provider ?? ANTHROPIC;

/** Platform model id for a Claude model id ("claude-opus-5-5" → "anthropic.claude-opus-5-5" on Bedrock). */
export function modelFor(client: ClaudeClient, model: string): string {
  if (providerOf(client).kind !== "bedrock" || model.includes("anthropic.") || model.startsWith("arn:")) return model;
  return `anthropic.${model}`;
}

/** Request fields only some platforms (and models: pass `model`, Haiku 5.5 has no fallback) accept. */
export function extrasFor(client: ClaudeClient, model?: string): { betas?: string[]; fallbacks?: "default" } {
  if (model && !hasServerFallback(model)) return {};
  return providerOf(client).serverFallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" } : {};
}

/**
 * Prompt-cache markers for the chat request (agent.ts). `stable` goes on the SYSTEM_PROMPT block
 * (tools + system prompt) and on the memory block, `tail` on the newest user turn, `auto` is the
 * top-level automatic breakpoint that follows the tool loop. All four share one TTL, so the
 * "longer TTL first" rule holds wherever the automatic marker lands.
 */
export function cachePolicy(
  client: ClaudeClient,
  /** `5m`: same markers with the default 5-minute TTL (scheduled background runs, which rarely find the 1 h cache warm). */
  opts: { ttl?: "5m" } = {},
): { stable: BetaCacheControlEphemeral; tail: BetaCacheControlEphemeral; auto?: BetaCacheControlEphemeral } {
  if (!providerOf(client).extendedCache) return { stable: { type: "ephemeral" }, tail: { type: "ephemeral" } };
  if (opts.ttl === "5m") {
    const five: BetaCacheControlEphemeral = { type: "ephemeral" };
    return { stable: five, tail: five, auto: five };
  }
  const hour: BetaCacheControlEphemeral = { type: "ephemeral", ttl: "1h" };
  return { stable: hour, tail: hour, auto: hour };
}

export class FeatureUnavailableError extends Error {}
