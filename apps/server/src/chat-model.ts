/**
 * What the Connectors page shows next to the Chat model choice: the three tiers with prices, the
 * current value (and whether STEWARD_CHAT_MODEL locks it), the deferred-tools toggle, and eval
 * pass rates per model when `npm run eval` has recorded them in evals/baseline.json ("_models").
 */
import { existsSync, readFileSync } from "node:fs";
import { CHAT_TIERS, priceFor } from "@steward/brain";
import type { RuntimeConfig } from "./config.ts";

export interface EvalResult {
  passed: number;
  total: number;
  costUsd: number;
  at: string;
}

const BASELINE = new URL("../../../evals/baseline.json", import.meta.url);

/** Per-model eval results ("_models" in evals/baseline.json); empty when absent or unreadable. */
export function evalResults(file: URL | string = BASELINE): Record<string, EvalResult> {
  try {
    if (!existsSync(file)) return {};
    const raw = JSON.parse(readFileSync(file, "utf8")) as { _models?: Record<string, Partial<EvalResult>> };
    const out: Record<string, EvalResult> = {};
    for (const [model, r] of Object.entries(raw._models ?? {})) {
      if (typeof r?.passed === "number" && typeof r.total === "number" && r.total > 0) {
        out[model] = { passed: r.passed, total: r.total, costUsd: Number(r.costUsd ?? 0), at: String(r.at ?? "") };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function chatModelView(
  config: RuntimeConfig,
  results: Record<string, EvalResult> = evalResults(),
  /** The active selection (model-connections.ts); absent = the legacy `claude` / `chat` settings. */
  active?: { model: string; locked: boolean; applies: boolean; provider: string },
) {
  const provider = active?.provider ?? config.get("claude").provider;
  const chat = { ...config.get("chat"), ...(active && { model: active.model }) };
  const field = config.view().chat;
  const src = (key: string) => field.find((f) => f.key === key);
  return {
    provider,
    /** The choice applies only on Claude providers; others use their main model. */
    applies: active?.applies ?? (provider === "anthropic" || provider === "bedrock"),
    /** Tool search runs only on the Claude API (see ProviderInfo.toolSearch). */
    deferAvailable: provider === "anthropic",
    model: chat.model,
    modelLocked: active?.locked ?? src("model")?.source === "env",
    deferTools: chat.deferTools === "on",
    deferLocked: src("deferTools")?.source === "env",
    env: { model: "STEWARD_CHAT_MODEL", deferTools: "STEWARD_DEFER_TOOLS" },
    tiers: CHAT_TIERS.map((t) => ({ ...t, price: priceFor(t.model), eval: results[t.model] ?? null, evalDeferred: results[`${t.model}+defer`] ?? null })),
    customEval: CHAT_TIERS.some((t) => t.model === chat.model) ? null : (results[chat.model] ?? null),
  };
}
