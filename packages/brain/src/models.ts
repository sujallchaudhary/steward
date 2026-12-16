/**
 * Model routing. One place to change models/effort per job.
 * Chat runs at low effort (snappy, cheap); planning and reviews think harder.
 */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface Route {
  model: string;
  effort: Effort;
  maxTokens: number;
  /** For non-Claude providers: "fast" routes use the configured fast model, the rest the main model. */
  tier?: "main" | "fast";
}

const env = (key: string, fallback: string) => process.env[key] ?? fallback;

export const ROUTES = {
  chat: { model: env("STEWARD_CHAT_MODEL", "claude-opus-5-5"), effort: "low", maxTokens: 16_000 },
  plan: { model: env("STEWARD_PLAN_MODEL", "claude-opus-5-5"), effort: "medium", maxTokens: 16_000 },
  review: { model: env("STEWARD_REVIEW_MODEL", "claude-opus-5-5"), effort: "high", maxTokens: 32_000 },
  /** Proactive observer: prepares drafts for matters. Low effort keeps background work cheap. */
  observe: { model: env("STEWARD_OBSERVE_MODEL", "claude-opus-5-5"), effort: "low", maxTokens: 4_000 },
  classify: { model: env("STEWARD_CLASSIFY_MODEL", "claude-haiku-5-5"), effort: "low", maxTokens: 4_000, tier: "fast" },
  /** Reflective heartbeat (heartbeat.ts): one short structured verdict on a compact diff digest, usually "silent". */
  heartbeat: { model: env("STEWARD_HEARTBEAT_MODEL", "claude-haiku-5-5"), effort: "low", maxTokens: 2_000, tier: "fast" },
} satisfies Record<string, Route>;

/** Server-side refusal fallback: on a policy decline the API re-runs the turn on a suitable model. */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** USD per 1M tokens (Anthropic list prices, Nov 2026). Used only for the spend guardrail estimate. */
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
};
const UNKNOWN_PRICE = PRICES["claude-opus-5-5"]!;

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Estimated cost; cache writes are billed at 1.25x input. Unknown models are priced as Opus (conservative). */
export function estimateCostUsd(model: string, u: TokenUsage): number {
  // Bedrock reports "anthropic.claude-…" (or a regional "us.anthropic.…" profile): price by the base id.
  // Partner pricing can differ from these list prices; the estimate is for the spend guardrail.
  const base = model.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, "");
  const p = PRICES[base] ?? UNKNOWN_PRICE;
  const cost =
    u.input_tokens * p.input +
    (u.cache_creation_input_tokens ?? 0) * p.input * 1.25 +
    (u.cache_read_input_tokens ?? 0) * p.cacheRead +
    u.output_tokens * p.output;
  return cost / 1_000_000;
}

/** Worst-case cost of one call on a route: full max_tokens output plus `inputTokens` uncached. */
export function worstCaseUsd(route: Route, inputTokens: number): number {
  return estimateCostUsd(route.model, { input_tokens: inputTokens, output_tokens: route.maxTokens });
}
