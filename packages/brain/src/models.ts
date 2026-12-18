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
  /**
   * Connected apps' trust check (app-trust.ts): one short structured verdict per app call the agent
   * makes, inside the chat turn (not a proactive route). Fast tier: it must not slow the reply down.
   */
  app_trust: { model: env("STEWARD_APP_TRUST_MODEL", "claude-haiku-5-5"), effort: "low", maxTokens: 1_000, tier: "fast" },
} satisfies Record<string, Route>;

// ---- Chat model tiers (dashboard: Connectors → Claude → Chat model; config section `chat`) ----
// Claude providers only; non-Claude providers use their main model. All three accept the chat route
// as sent (output_config.effort, no thinking/tool_choice/prefill). Haiku 5.5 has no server-side
// fallback, so `extrasFor` leaves `fallbacks` off for it (`hasServerFallback`).
export type ChatTier = "best" | "balanced" | "economy";
export const CHAT_TIERS: ReadonlyArray<{ tier: ChatTier; model: string; label: string; hint: string }> = [
  { tier: "best", model: "claude-opus-5-5", label: "Best · Opus 5.5", hint: "Strongest judgment and tool use. $4 / $20 per million tokens." },
  { tier: "balanced", model: "claude-sonnet-5-5", label: "Balanced · Sonnet 5.5", hint: "Close to Opus on everyday chat at half the price. $2 / $10." },
  { tier: "economy", model: "claude-haiku-5-5", label: "Economy · Haiku 5.5", hint: "Fast and very cheap; may miss nuance or multi-step requests. $0.10 / $0.50." },
];
export const DEFAULT_CHAT_MODEL = "claude-opus-5-5";

/** The chat route for the chosen model (dashboard value, read at use time). Empty = ROUTES.chat. */
export function chatRoute(model?: string | null): Route {
  return model?.trim() ? { ...ROUTES.chat, model: model.trim() } : ROUTES.chat;
}

/** Whether the model accepts server-side refusal fallbacks (Haiku 5.5 doesn't: don't send `fallbacks`). */
export const hasServerFallback = (model: string): boolean => !/claude-haiku-5-5/.test(model);
// ---- end chat model tiers ----

/** Server-side refusal fallback: on a policy decline the API re-runs the turn on a suitable model. */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** USD per 1M tokens (Anthropic list prices, Nov 2026). Used only for the spend guardrail estimate. */
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
};
const UNKNOWN_PRICE = PRICES["claude-opus-5-5"]!;

/** List price for a Claude model id (null when unknown). */
export function priceFor(model: string): { input: number; output: number; cacheRead: number } | null {
  return PRICES[model.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, "")] ?? null;
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  /** Per-TTL split of cache writes (the API reports it when cache_control is used). */
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
}

/** Cache-write cost in input-token units: 5-minute writes bill at 1.25x input, 1-hour writes at 2x. */
function cacheWriteUnits(u: TokenUsage): number {
  const total = u.cache_creation_input_tokens ?? 0;
  const oneHour = Math.min(u.cache_creation?.ephemeral_1h_input_tokens ?? 0, total);
  return (total - oneHour) * 1.25 + oneHour * 2;
}

/** Estimated cost; cache writes bill at 1.25x input (5 min) or 2x (1 h). Unknown models are priced as Opus (conservative). */
export function estimateCostUsd(model: string, u: TokenUsage): number {
  // Bedrock reports "anthropic.claude-…" (or a regional "us.anthropic.…" profile): price by the base id.
  // Partner pricing can differ from these list prices; the estimate is for the spend guardrail.
  const base = model.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, "");
  const p = PRICES[base] ?? UNKNOWN_PRICE;
  const cost =
    u.input_tokens * p.input +
    cacheWriteUnits(u) * p.input +
    (u.cache_read_input_tokens ?? 0) * p.cacheRead +
    u.output_tokens * p.output;
  return cost / 1_000_000;
}

/** Worst-case cost of one call on a route: full max_tokens output plus `inputTokens` uncached. */
export function worstCaseUsd(route: Route, inputTokens: number): number {
  return estimateCostUsd(route.model, { input_tokens: inputTokens, output_tokens: route.maxTokens });
}
