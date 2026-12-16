/**
 * Where Claude runs: the Claude API (Anthropic) or Amazon Bedrock (the SDK's official
 * AnthropicBedrockMantle client: same Messages API, your AWS credentials and credits).
 *
 * Every Claude call goes through `modelFor` / `extrasFor` so platform differences live here:
 *   - Bedrock model ids take an "anthropic." prefix
 *   - server-side refusal fallbacks are Claude-API only (Steward already handles a refusal reply)
 *   - the web_search server tool is not offered on Bedrock (only learning recommendations use it)
 * Feature support: see the claude-api skill's platform-availability table.
 */
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { FALLBACK_BETA } from "./models.ts";

export type ProviderKind = "anthropic" | "bedrock";

export interface ProviderInfo {
  kind: ProviderKind;
  label: string;
  webSearch: boolean;
  serverFallbacks: boolean;
}

/** The slice of the SDK Steward uses; both the Anthropic and Bedrock clients satisfy it. */
export interface ClaudeClient {
  beta: Pick<Anthropic["beta"], "messages">;
  /** Absent = Claude API (keeps tests and fakes simple). */
  provider?: ProviderInfo;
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
}

const ANTHROPIC: ProviderInfo = { kind: "anthropic", label: "Claude API", webSearch: true, serverFallbacks: true };

export function createClaudeClient(cfg: ProviderConfig): ClaudeClient {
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
  };
}

export const providerOf = (client: ClaudeClient): ProviderInfo => client.provider ?? ANTHROPIC;

/** Platform model id for a Claude model id ("claude-opus-5-5" → "anthropic.claude-opus-5-5" on Bedrock). */
export function modelFor(client: ClaudeClient, model: string): string {
  if (providerOf(client).kind !== "bedrock" || model.includes("anthropic.") || model.startsWith("arn:")) return model;
  return `anthropic.${model}`;
}

/** Request fields only some platforms accept. */
export function extrasFor(client: ClaudeClient): { betas?: string[]; fallbacks?: "default" } {
  return providerOf(client).serverFallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" } : {};
}

export class FeatureUnavailableError extends Error {}
