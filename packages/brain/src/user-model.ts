/**
 * A synthesised picture of you: once a week, one structured call reads a digest of code-computed
 * evidence (core/services/user-model.ts) and proposes up to 5 hypotheses about how the user works
 * ("You overcommit on Mondays"), each citing evidence ids from the digest. Code drops any hypothesis
 * whose ids aren't real, never re-files one the user rejected, and files the rest as memory
 * proposals the user confirms. Nothing reaches the Manual of Me without the user's say-so.
 */
import {
  buildUserModelDigest,
  getCursor,
  getProfile,
  knownPatterns,
  localDate,
  localToDate,
  saveHypotheses,
  setCursor,
  spendSince,
  untrusted,
} from "@steward/core";
import { z } from "zod";
import { BudgetExceededError, type LlmDeps, budgetLeft, structured } from "./llm.ts";
import { ROUTES, type Route, worstCaseUsd } from "./models.ts";
import { PROACTIVE_ROUTES } from "./observer.ts";

export const USER_MODEL_CURSOR = "user-model";
/** Weekly, so the stronger model at medium effort; small digest in, ≤5 short hypotheses out. */
export const USER_MODEL_ROUTE: Route = { model: ROUTES.review.model, effort: "medium", maxTokens: 6_000 };

const Schema = z.object({
  hypotheses: z
    .array(
      z.object({
        text: z.string().describe('One short second-person sentence, e.g. "You overcommit on Mondays"'),
        evidence_ids: z.array(z.string()).min(1).max(4).describe("Ids of the digest lines that support it, exactly as given (e.g. day-mon, q3)"),
      }),
    )
    .max(5),
});

const SYSTEM = `You help a personal assistant understand how its single user works. You get numbered evidence: lines of numbers computed exactly from their data, and a few of their own messages.
Propose up to 5 hypotheses about their habits, tendencies and preferences (e.g. "You overcommit on Mondays", "You answer me faster in the evening", "You keep promises to people but let your own priorities slip").
Rules:
- Each hypothesis must be clearly supported by the evidence it cites; cite only ids that appear in the evidence, exactly as written.
- Neutral, kind, specific. No diagnosis, no judgement, nothing about health, money, relationships or beliefs unless the user said it about themselves.
- Never invent numbers; don't restate a single number as a pattern.
- Skip anything in "Already known or rejected".
- Thin or mixed evidence: return fewer, or none. An empty list is a fine answer.`;

export interface UserModelResult {
  proposed: number;
  dropped: number;
  skipped?: "already" | "thin" | "allowance" | "budget" | "error";
}

const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/** Once per local week: build the digest, make one call (budget-checked), file validated hypotheses. */
export async function synthesiseUserModel(
  deps: LlmDeps & { proactiveBudgetUsd?: number; force?: boolean },
  now = (deps.now ?? (() => new Date()))(),
): Promise<UserModelResult> {
  const { db } = deps;
  const digest = await buildUserModelDigest(db, now);
  const week = dayNumber(digest.weekStart);
  if (!deps.force && (await getCursor(db, USER_MODEL_CURSOR)) === week) return { proposed: 0, dropped: 0, skipped: "already" };
  if (!digest.enough || !digest.metricsText) {
    await setCursor(db, USER_MODEL_CURSOR, week);
    return { proposed: 0, dropped: 0, skipped: "thin" };
  }

  const known = (await knownPatterns(db)).slice(0, 60);
  const user = [
    `Today is ${localDate(now, (await getProfile(db)).timezone)}.`,
    "",
    "Evidence (computed):",
    digest.metricsText,
    "",
    "Evidence (the user's own messages):",
    digest.quotesText ? untrusted("the user's own chat messages", digest.quotesText) : "(none)",
    "",
    `Already known or rejected (don't repeat): ${known.map((m) => `${m.text}${m.status === "rejected" ? " [rejected]" : ""}`).join("; ") || "none"}`,
  ].join("\n");

  // Background allowance (worst case) and the daily budget: no call when either is spent.
  const profile = await getProfile(db);
  const dayStart = localToDate(localDate(now, profile.timezone), "00:00", profile.timezone);
  if ((await spendSince(db, dayStart, PROACTIVE_ROUTES)) + worstCaseUsd(USER_MODEL_ROUTE, Math.ceil(user.length / 3) + 1_000) > (deps.proactiveBudgetUsd ?? 0.5)) {
    return { proposed: 0, dropped: 0, skipped: "allowance" };
  }
  if ((await budgetLeft(db, now, deps.dailyBudgetUsd)) <= 0) return { proposed: 0, dropped: 0, skipped: "budget" };

  let out: z.infer<typeof Schema>;
  try {
    out = await structured({ ...deps, now: () => now }, { route: USER_MODEL_ROUTE, routeName: "user_model", system: SYSTEM, user, schema: Schema });
  } catch (err) {
    return { proposed: 0, dropped: 0, skipped: err instanceof BudgetExceededError ? "budget" : "error" };
  }
  const r = await saveHypotheses(db, out.hypotheses, digest.evidence, now);
  await setCursor(db, USER_MODEL_CURSOR, week);
  return { proposed: r.saved.length, dropped: r.dropped.length };
}
