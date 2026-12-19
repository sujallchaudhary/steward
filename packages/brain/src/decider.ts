/**
 * Fast, cheap, calibrated yes/no decisions ("is this nudge worth sending right now?").
 *
 * The decision model is a choice (Connectors → Models → Decisions; `createDecider`):
 *   - "auto" (default): Nace Drex when a Nace key is set, else the active selection's fast model
 *   - "nace": Nace Drex (`nace-sdk`, POST /v1/systemone), a dedicated decision model returning
 *     calibrated probabilities at ~$0.04 per 1M input tokens
 *   - "model": any model from any connection (Groq, Gemini Flash-Lite, GPT mini, Haiku, a local
 *     Ollama model…) with structured output `{ probability }` through the AI SDK or the Claude SDK
 * A failing decider falls back to the active selection's fast model, then to a conservative default.
 *
 * PRIVACY RULE: callers pass only non-sensitive *features* (types, counts, minutes, local hour),
 * never task titles, names or message text. `assertNoFreeText` enforces this on EVERY path (Nace,
 * any model, the chain), before anything leaves the process.
 */
import { NaceClient, noul } from "nace-sdk";
import { z } from "zod";
import { type LlmDeps, structured } from "./llm.ts";
import { ROUTES } from "./models.ts";

export type Features = Record<string, string | number | boolean | null>;

export interface Decider {
  readonly name: string;
  /** Probability (0..1) that the answer to `question` is yes, given non-sensitive `features`. */
  yes(question: string, features: Features): Promise<number>;
}

/** Features must be short enums/numbers, not prose: free text is where personal data hides. */
export function assertNoFreeText(features: Features): void {
  for (const [k, v] of Object.entries(features)) {
    if (typeof v === "string" && (v.length > 32 || /\s{1}\S+\s+\S+/.test(v))) {
      throw new Error(`Decider feature "${k}" looks like free text; pass enums/numbers only`);
    }
  }
}

export class NaceDecider implements Decider {
  readonly name = "nace";
  private client: NaceClient;
  constructor(apiKey: string, private model = "drex-latest") {
    this.client = new NaceClient({ apiKey, timeout: 15_000, retry: { maxRetries: 1, timeoutMs: 20_000 } });
  }
  async yes(question: string, features: Features): Promise<number> {
    assertNoFreeText(features);
    const { answers } = await this.client.systemOne({
      model: this.model,
      state: JSON.stringify(features),
      questions: { q: noul(question) },
    });
    return clamp(answers.q.noul);
  }
}

/**
 * Any model as the decider: one structured `{ probability }` call on the fast route of `deps.client`
 * (an AI SDK backend or a Claude client; build a client whose fast model is the chosen one).
 */
export class ModelDecider implements Decider {
  constructor(private deps: LlmDeps, readonly name = "model") {}
  async yes(question: string, features: Features): Promise<number> {
    assertNoFreeText(features);
    const out = await structured(this.deps, {
      route: ROUTES.classify,
      routeName: "decide",
      system:
        "You make one calibrated yes/no judgement for a personal assistant. Reply with the probability (0 to 1) that the answer is yes. Be calibrated: 0.5 means genuinely unsure.",
      user: `Question: ${question}\nFacts: ${JSON.stringify(features)}`,
      schema: z.object({ probability: z.number().min(0).max(1) }),
    });
    return clamp(out.probability);
  }
}

/** The previous name of the model decider (Claude Haiku was the only model option). */
export class ClaudeDecider extends ModelDecider {
  constructor(deps: LlmDeps) {
    super(deps, "claude-haiku");
  }
}

/** Tries each decider in order; if all fail, returns `fallback` (so a dead API never blocks the bot). */
export class ChainDecider implements Decider {
  readonly name: string;
  constructor(private chain: Decider[], private fallback = 0.5, private onError?: (d: string, e: unknown) => void) {
    this.name = chain.map((d) => d.name).join("→");
  }
  async yes(question: string, features: Features): Promise<number> {
    // Free text never reaches any decider, and doesn't fall through to the next one either.
    try {
      assertNoFreeText(features);
    } catch (err) {
      this.onError?.(this.name, err);
      return this.fallback;
    }
    for (const d of this.chain) {
      try {
        return await d.yes(question, features);
      } catch (err) {
        this.onError?.(d.name, err);
      }
    }
    return this.fallback;
  }
}

export type DecisionSource = "auto" | "nace" | "model";

export interface DeciderOptions {
  /** Which decision model to use (default "auto"). */
  source?: DecisionSource;
  naceApiKey?: string;
  /** source "model": the chosen model (a client whose fast model is it) and a display name. */
  model?: { deps: LlmDeps; name: string };
  onError?: (d: string, e: unknown) => void;
}

/**
 * The decider chain for a choice. `deps` is the active selection (its fast model is the fallback).
 *   auto  → Nace (when keyed) → active fast model
 *   nace  → Nace (when keyed) → active fast model
 *   model → the chosen model → active fast model (skipped when it is the same model)
 * Every path ends in the conservative default (0.5) when all of them fail.
 */
export function createDecider(deps: LlmDeps, opts: DeciderOptions = {}): Decider {
  const chain: Decider[] = [];
  const source = opts.source ?? "auto";
  if (source === "model" && opts.model) chain.push(new ModelDecider(opts.model.deps, opts.model.name));
  else if (opts.naceApiKey && source !== "model") chain.push(new NaceDecider(opts.naceApiKey));
  if (!(source === "model" && opts.model && opts.model.deps.client === deps.client)) chain.push(new ModelDecider(deps, "fast-model"));
  return new ChainDecider(chain, 0.5, opts.onError);
}

const clamp = (p: number) => (Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 0.5);
