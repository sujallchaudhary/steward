/**
 * Where Claude runs: the Claude API (Anthropic) or Amazon Bedrock (the SDK's official
 * AnthropicBedrockMantle client: same Messages API, your AWS credentials and credits).
 *
 * Every Claude call goes through `modelFor` / `extrasFor` so platform differences live here:
 *   - Bedrock model ids take an "anthropic." prefix
 *   - server-side refusal fallbacks are Claude-API only (Steward already handles a refusal reply)
 *   - the web_search server tool is not offered on Bedrock (only learning recommendations use it)
 * Feature support: see the claude-api skill's platform-availability table.
 *
 * Any other provider (OpenAI, Google Gemini, OpenRouter, Ollama, any OpenAI-compatible API) runs
 * through the Vercel AI SDK: the client then carries an `ai` backend and the two call paths
 * (`structured` in llm.ts, `respond` in agent.ts) use it instead of the Claude SDK. Claude-only
 * features (prompt caching, effort, refusal fallbacks, web search) don't apply there.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { BetaCacheControlEphemeral } from "@anthropic-ai/sdk/resources/beta/messages";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { FALLBACK_BETA, type Route, hasServerFallback } from "./models.ts";

export const CLAUDE_KINDS = ["anthropic", "bedrock"] as const;
export const AI_SDK_KINDS = ["openai", "google", "openrouter", "ollama", "openai-compatible"] as const;
export type AiSdkKind = (typeof AI_SDK_KINDS)[number];
export type ProviderKind = (typeof CLAUDE_KINDS)[number] | AiSdkKind;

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
  /** False when the configured (non-Claude) model can't take images (dashboard setting). Absent = it can. */
  vision?: boolean;
}

/** A non-Claude model behind the Vercel AI SDK. */
export interface AiBackend {
  model(tier: "main" | "fast"): LanguageModel;
  modelIds: { main: string; fast: string };
  /** USD per million tokens (user-entered; 0 for local models), so the spend caps keep working. */
  price: { inputPerM: number; outputPerM: number };
}

/** The slice of the SDK Steward uses; both the Anthropic and Bedrock clients satisfy it. */
export interface ClaudeClient {
  beta: Pick<Anthropic["beta"], "messages">;
  /** Absent = Claude API (keeps tests and fakes simple). */
  provider?: ProviderInfo;
  /** Present for non-Claude providers: calls go through the AI SDK instead of `beta`. */
  ai?: AiBackend;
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
  /** Bedrock: explicit AWS access key pair. */
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
  /** Non-Claude providers: model ids, API key, base URL and prices. */
  model?: string;
  fastModel?: string;
  apiKey?: string;
  baseUrl?: string;
  inputPricePerM?: number;
  outputPricePerM?: number;
  /** Non-Claude providers: false when the model can't take images (photos then get a clear reply). */
  vision?: boolean;
}

const AI_LABELS: Record<AiSdkKind, string> = {
  openai: "OpenAI",
  google: "Google Gemini",
  openrouter: "OpenRouter",
  ollama: "Ollama (local)",
  "openai-compatible": "OpenAI-compatible API",
};

/** The AI SDK provider for a non-Claude kind. */
function aiProvider(cfg: ProviderConfig & { kind: AiSdkKind }): (id: string) => LanguageModel {
  switch (cfg.kind) {
    case "openai": {
      const p = createOpenAI(cfg.apiKey ? { apiKey: cfg.apiKey, ...(cfg.baseUrl && { baseURL: cfg.baseUrl }) } : {});
      return (id) => p(id);
    }
    case "google": {
      const p = createGoogleGenerativeAI(cfg.apiKey ? { apiKey: cfg.apiKey } : {});
      return (id) => p(id);
    }
    case "openrouter":
    case "ollama":
    case "openai-compatible": {
      const baseURL =
        cfg.baseUrl ?? (cfg.kind === "openrouter" ? "https://openrouter.ai/api/v1" : cfg.kind === "ollama" ? "http://localhost:11434/v1" : undefined);
      if (!baseURL) throw new Error("An OpenAI-compatible provider needs a base URL");
      const p = createOpenAICompatible({
        name: cfg.kind,
        baseURL,
        ...(cfg.apiKey && { apiKey: cfg.apiKey }),
        includeUsage: true,
        supportsStructuredOutputs: true,
      });
      return (id) => p(id);
    }
  }
}

function aiClient(cfg: ProviderConfig & { kind: AiSdkKind }): ClaudeClient {
  if (!cfg.model) throw new Error(`${AI_LABELS[cfg.kind]} needs a model id`);
  const make = aiProvider(cfg);
  const ids = { main: cfg.model, fast: cfg.fastModel || cfg.model };
  const models = { main: make(ids.main), fast: ids.fast === ids.main ? undefined : make(ids.fast) };
  return {
    beta: {
      get messages(): never {
        throw new FeatureUnavailableError(`This step needs Claude; the current provider is ${AI_LABELS[cfg.kind]}.`);
      },
    },
    provider: { kind: cfg.kind, label: `${AI_LABELS[cfg.kind]} · ${ids.main}`, webSearch: false, serverFallbacks: false, ...(cfg.vision === false && { vision: false }) },
    ai: {
      model: (tier) => (tier === "fast" && models.fast ? models.fast : models.main),
      modelIds: ids,
      price: { inputPerM: cfg.inputPricePerM ?? 0, outputPerM: cfg.outputPricePerM ?? 0 },
    },
  };
}

/** Which configured model a route uses on a non-Claude provider. */
export const tierOf = (route: Route): "main" | "fast" => route.tier ?? "main";

/** Cost of a non-Claude call from the user-entered prices. */
export function aiCostUsd(ai: AiBackend, inputTokens: number, outputTokens: number): number {
  return (inputTokens * ai.price.inputPerM + outputTokens * ai.price.outputPerM) / 1_000_000;
}

const ANTHROPIC: ProviderInfo = { kind: "anthropic", label: "Claude API", webSearch: true, serverFallbacks: true, extendedCache: true, toolSearch: true };

export function createClaudeClient(cfg: ProviderConfig): ClaudeClient {
  if ((AI_SDK_KINDS as readonly string[]).includes(cfg.kind)) return aiClient(cfg as ProviderConfig & { kind: AiSdkKind });
  if (cfg.kind === "bedrock") {
    const region = cfg.awsRegion ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
    if (!region) throw new Error("Amazon Bedrock needs a region: set AWS_REGION (e.g. us-east-1).");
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
    };
  }
  const inner = new Anthropic(cfg.anthropicApiKey ? { apiKey: cfg.anthropicApiKey } : {});
  return { beta: inner.beta, provider: ANTHROPIC };
}

/** A client that explains why Claude isn't available (bad or missing configuration) when used. */
export function unavailableClient(reason: string): ClaudeClient {
  return {
    beta: {
      get messages(): never {
        throw new FeatureUnavailableError(`Claude isn't configured: ${reason}. Fix it under Connectors → Claude.`);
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
export function cachePolicy(client: ClaudeClient): { stable: BetaCacheControlEphemeral; tail: BetaCacheControlEphemeral; auto?: BetaCacheControlEphemeral } {
  if (!providerOf(client).extendedCache) return { stable: { type: "ephemeral" }, tail: { type: "ephemeral" } };
  const hour: BetaCacheControlEphemeral = { type: "ephemeral", ttl: "1h" };
  return { stable: hour, tail: hour, auto: hour };
}

export class FeatureUnavailableError extends Error {}
