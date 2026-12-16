/**
 * Pace per type of work. Pure and deterministic: given finished tasks with an estimate and the
 * focus time actually spent on them, learn how long things really take.
 *
 * Small data is the normal case (a handful of tasks a week), so:
 *  - the global multiplier needs 3+ samples, else estimates are trusted (1.0)
 *  - a bucket (type of work, goal, energy level, task kind) needs 3+ samples of its own and is
 *    shrunk toward the global multiplier, so three odd tasks can't swing a whole category
 *  - a task uses the most specific reliable bucket it matches: type → goal → energy → kind → global
 */
import type { Energy, TaskKind } from "../db/schema.ts";

export const MIN_PACE_SAMPLES = 3;
export const MIN_BUCKET_SAMPLES = 3;
/** Pseudo-samples of the global multiplier mixed into each bucket (shrinkage toward the global pace). */
const PRIOR_WEIGHT = 2;

export type PaceDimension = "type" | "goal" | "energy" | "kind";

export interface PaceBucket {
  /** e.g. "type:writing", "goal:<uuid>", "energy:high", "kind:follow_up". */
  key: string;
  dimension: PaceDimension;
  /** Reads well before "takes you …": "writing", "work on “Launch”", "high-energy work". */
  label: string;
  multiplier: number;
  samples: number;
}

export interface Pace {
  /** Actual ÷ estimated time (1 = estimates are right; 1.4 = things take 40% longer). */
  multiplier: number;
  samples: number;
  /** Buckets with enough samples of their own (absent when there are none). */
  buckets?: PaceBucket[];
}

export interface PaceSample {
  /** Actual ÷ estimated minutes for one finished task. */
  ratio: number;
  title: string;
  kind: TaskKind;
  energy: Energy | null;
  goalId: string | null;
  goalTitle?: string | null;
}

export interface PaceSubject {
  title?: string | null;
  kind: TaskKind;
  energy?: Energy | null;
  goalId?: string | null;
  goalTitle?: string | null;
}

// First match wins, so the more telling verbs come first ("review the draft" is reviewing).
const WORK_TYPES: Array<[type: string, label: string, pattern: RegExp]> = [
  ["review", "reviewing", /\b(review|proofread|feedback on|critique)\b/],
  ["writing", "writing", /\b(write|writing|rewrite|draft|blog|essay|article|proposal|newsletter|outline|copywriting|edit(ing)? the)\b/],
  ["coding", "coding", /\b(code|coding|implement|refactor|debug|bug|deploy|ship|migrat(e|ion)|script|api|endpoint|pr|pull request|unit tests?)\b/],
  ["design", "design work", /\b(design|mockups?|wireframes?|figma|slides|deck|presentation)\b/],
  ["reading", "reading", /\b(read|reading|research|study|paper|chapter)\b/],
  ["messages", "messaging", /\b(e-?mails?|inbox|reply|respond|message|slack|dm|call|ring|whatsapp)\b/],
  ["admin", "admin", /\b(pay|bill|invoice|expenses?|tax(es)?|renew|form|appointment|bank|errands?|groceries|admin)\b/],
  ["planning", "planning", /\b(plan|planning|roadmap|strategy|prep|prepare|organi[sz]e)\b/],
];
const TYPE_LABEL = new Map(WORK_TYPES.map(([t, l]) => [t, l]));

/** The type of work a task title describes, from plain keywords (null when nothing matches). */
export function workType(title: string | null | undefined): string | null {
  const t = (title ?? "").toLowerCase();
  return WORK_TYPES.find(([, , re]) => re.test(t))?.[0] ?? null;
}

const KIND_LABEL: Record<TaskKind, string> = { task: "task work", commitment: "commitment work", follow_up: "follow-up work" };

/** The buckets a task belongs to, most specific first. */
export function paceKeys(s: PaceSubject): Array<Omit<PaceBucket, "multiplier" | "samples">> {
  const keys: Array<Omit<PaceBucket, "multiplier" | "samples">> = [];
  const type = workType(s.title);
  if (type) keys.push({ key: `type:${type}`, dimension: "type", label: TYPE_LABEL.get(type)! });
  if (s.goalId) {
    const g = (s.goalTitle ?? "").trim();
    keys.push({ key: `goal:${s.goalId}`, dimension: "goal", label: g ? `work on “${g.length > 40 ? `${g.slice(0, 39)}…` : g}”` : "work on this goal" });
  }
  if (s.energy) keys.push({ key: `energy:${s.energy}`, dimension: "energy", label: `${s.energy}-energy work` });
  keys.push({ key: `kind:${s.kind}`, dimension: "kind", label: KIND_LABEL[s.kind] });
  return keys;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
const clampPace = (x: number) => Math.round(Math.min(2.5, Math.max(0.6, x)) * 100) / 100;

/** The global multiplier (median, clamped 0.6–2.5) plus every bucket with enough samples. */
export function paceFromSamples(samples: PaceSample[]): Pace {
  const n = samples.length;
  if (n < MIN_PACE_SAMPLES) return { multiplier: 1, samples: n };
  const global = clampPace(median(samples.map((s) => s.ratio)));
  const groups = new Map<string, { meta: Omit<PaceBucket, "multiplier" | "samples">; ratios: number[] }>();
  for (const s of samples) {
    for (const meta of paceKeys(s)) {
      const g = groups.get(meta.key) ?? { meta, ratios: [] };
      g.ratios.push(s.ratio);
      groups.set(meta.key, g);
    }
  }
  const buckets = [...groups.values()]
    // A bucket holding every sample says nothing the global multiplier doesn't.
    .filter((g) => g.ratios.length >= MIN_BUCKET_SAMPLES && g.ratios.length < n)
    .map(({ meta, ratios }) => ({
      ...meta,
      multiplier: clampPace((ratios.length * median(ratios) + PRIOR_WEIGHT * global) / (ratios.length + PRIOR_WEIGHT)),
      samples: ratios.length,
    }))
    .sort((a, b) => b.samples - a.samples || a.key.localeCompare(b.key));
  return buckets.length ? { multiplier: global, samples: n, buckets } : { multiplier: global, samples: n };
}

/** The multiplier for one task: its most specific reliable bucket, else the global pace (1.0 until learned). */
export function paceFor(s: PaceSubject | null, pace: Pace): { multiplier: number; bucket?: PaceBucket } {
  if (s && pace.buckets?.length) {
    for (const k of paceKeys(s)) {
      const b = pace.buckets.find((x) => x.key === k.key);
      if (b) return { multiplier: b.multiplier, bucket: b };
    }
  }
  return { multiplier: pace.multiplier };
}

/** "writing takes you 1.6× longer than you estimate". */
export function paceLine(b: Pick<PaceBucket, "label" | "multiplier">): string {
  if (b.multiplier >= 1.05) return `${b.label} takes you ${b.multiplier}× longer than you estimate`;
  if (b.multiplier <= 0.95) return `${b.label} takes you only ${b.multiplier}× your estimate`;
  return `${b.label} goes about as you estimate`;
}
