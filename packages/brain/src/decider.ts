/**
 * Fast, cheap, calibrated yes/no decisions ("is this nudge worth sending right now?").
 *
 * Primary: Nace Drex (`nace-sdk`, POST /v1/systemone), a decision model returning calibrated
 * probabilities at ~$0.04 per 1M input tokens. Fallback: Claude Haiku with structured output.
 *
 * PRIVACY RULE: Nace's docs don't state retention/training for Drex inputs, so callers must pass
 * only non-sensitive *features* (types, counts, minutes, local hour), never task titles, names or
 * message text. `assertNoFreeText` enforces this for the Nace path.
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

export class ClaudeDecider implements Decider {
  readonly name = "claude-haiku";
  constructor(private deps: LlmDeps) {}
  async yes(question: string, features: Features): Promise<number> {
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

/** Tries each decider in order; if all fail, returns `fallback` (so a dead API never blocks the bot). */
export class ChainDecider implements Decider {
  readonly name: string;
  constructor(private chain: Decider[], private fallback = 0.5, private onError?: (d: string, e: unknown) => void) {
    this.name = chain.map((d) => d.name).join("→");
  }
  async yes(question: string, features: Features): Promise<number> {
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

export function createDecider(deps: LlmDeps, opts: { naceApiKey?: string; onError?: (d: string, e: unknown) => void } = {}): Decider {
  const chain: Decider[] = [];
  if (opts.naceApiKey) chain.push(new NaceDecider(opts.naceApiKey));
  chain.push(new ClaudeDecider(deps));
  return new ChainDecider(chain, 0.5, opts.onError);
}

const clamp = (p: number) => (Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 0.5);
