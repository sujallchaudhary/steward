/**
 * Model routing. One place to change models/effort per job.
 * Chat runs at low effort (snappy, cheap); planning and reviews think harder.
 */
import { type ModelPrice, catalogPrice, priceCost } from "./catalog/providers.ts";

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

// ---- Chat model tiers (dashboard: Connectors → Models → Chat model; config section `chat`) ----
// Claude providers only; non-Claude providers use their main model. All three accept the chat route
// as sent (output_config.effort, adaptive thinking with a summarized display, no tool_choice/prefill). Haiku 5.5 has no server-side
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

/**
 * The chat route's thinking setting. Opus 5.5 / Sonnet 5.5 / Haiku 5.5 always think adaptively and
 * default to `display: "omitted"`; "summarized" returns a readable summary for the dashboard (billed
 * the same). It is sent on every chat turn, whatever the channel, because a change of thinking
 * settings invalidates the messages cache. The summary is display-only: never stored or replayed.
 * Models before Claude 4.6 (and Haiku 4.5) don't take adaptive thinking: nothing is sent for them.
 */
export function chatThinking(model: string): { type: "adaptive"; display: "summarized" } | undefined {
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?(?![\d])/.exec(model);
  if (!m) return undefined;
  const major = Number(m[2]);
  const minor = m[3] && m[3].length <= 2 ? Number(m[3]) : 0; // "-20250929"-style dates aren't minors
  const adaptive = major >= 5 || (major === 4 && minor >= 6 && m[1] !== "haiku");
  return adaptive ? { type: "adaptive", display: "summarized" } : undefined;
}

/** Whether the model accepts server-side refusal fallbacks (Haiku 5.5 doesn't: don't send `fallbacks`). */
export const hasServerFallback = (model: string): boolean => !/claude-haiku-5-5/.test(model);
// ---- end chat model tiers ----

/** Server-side refusal fallback: on a policy decline the API re-runs the turn on a suitable model. */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/**
 * USD per 1M tokens (Anthropic list prices, Nov 2026): the fallback when the bundled catalog
 * (catalog/models.json) doesn't list a Claude model. Used only for the spend guardrail estimate.
 */
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
};
/** Conservative price for a model nobody lists (priced as Opus 5.5), so the spend caps never under-count. */
export const UNKNOWN_PRICE: ModelPrice = { input: 4, output: 20, cacheRead: 0.2 };

const claudeBase = (model: string) => model.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, "");

/** List price for a Claude model id (null when unknown). */
export function priceFor(model: string): { input: number; output: number; cacheRead: number } | null {
  const base = claudeBase(model);
  const listed = catalogPrice("anthropic", base);
  if (listed) return { input: listed.input, output: listed.output, cacheRead: listed.cacheRead ?? listed.input };
  return PRICES[base] ?? null;
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  /** Per-TTL split of cache writes (the API reports it when cache_control is used). */
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
}

/**
 * Price of any model on any provider: the catalog (Bedrock ids by their platform price, falling back
 * to the Anthropic list price of the base id), else the built-in Claude table, else null.
 */
export function modelPrice(model: string, provider = "anthropic"): ModelPrice | null {
  if (provider === "bedrock") return catalogPrice("bedrock", model) ?? priceFor(model);
  if (provider === "anthropic") return priceFor(model);
  return catalogPrice(provider, model);
}

/**
 * Estimated cost of a Claude SDK call (or any catalog model with `provider`); cache writes bill at
 * the model's cache-write rate (1.25x input for 5 min) or 2x input (1 h). Unknown models are priced
 * as Opus (conservative). Partner pricing can differ; the estimate is for the spend guardrail.
 */
export function estimateCostUsd(model: string, u: TokenUsage, provider = "anthropic"): number {
  const p = modelPrice(model, provider) ?? UNKNOWN_PRICE;
  return priceCost(p, {
    input: u.input_tokens,
    output: u.output_tokens,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
    cacheWrite1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
  });
}

/** Worst-case cost of one call on a route: full max_tokens output plus `inputTokens` uncached. */
export function worstCaseUsd(route: Route, inputTokens: number): number {
  return estimateCostUsd(route.model, { input_tokens: inputTokens, output_tokens: route.maxTokens });
}
