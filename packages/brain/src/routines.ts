/**
 * Learned routines, background half: code finds a repeated multi-step tool sequence in recent chat
 * turns (or the user saying "remember how to do this"), then the cheap model only names it and
 * words the steps from the user's own messages and the tool names. It never sees tool output, so a
 * page or email can't write a routine. The result is a *proposal*: active only once the user confirms.
 */
import {
  type RoutineCandidate,
  type RoutineStep,
  findRoutineCandidates,
  getProfile,
  knownRoutineSignatures,
  localDate,
  localToDate,
  proposeRoutine,
  recentChatTurns,
  settleRoutineUses,
  spendSince,
  untrusted,
} from "@steward/core";
import { z } from "zod";
import { BudgetExceededError, type LlmDeps, budgetLeft, structured } from "./llm.ts";
import { ROUTES, worstCaseUsd } from "./models.ts";
import { PROACTIVE_ROUTES } from "./observer.ts";

const RoutineSchema = z.object({
  name: z.string().describe('Short name in the user\'s terms, e.g. "Monthly invoices"'),
  when_to_use: z.string().describe('One line: when this applies, e.g. "When I ask to send this month\'s invoices"'),
  triggers: z.array(z.string()).max(3).describe("Short phrases the user used for it"),
  steps: z
    .array(z.object({ text: z.string().describe("One step, imperative, generic (no one-off amounts, dates or names)"), tool: z.string().nullable() }))
    .min(1)
    .max(8),
});

const SYSTEM = `You turn a repeated way of working into a short, reusable routine for a personal assistant.
You get the user's own messages from the chat turns where it happened and the assistant's tool names, in the order they ran.
- name: 2-5 words in the user's terms. when_to_use: one line. triggers: up to 3 short phrases the user actually used.
- steps: 2-8 short imperative steps that reproduce what the user wanted, generic enough to reuse (no one-off amounts, dates, people or ids). Set tool to the tool name a step uses (only names from the list), else null.
- Describe only what the user asked for. You never see tool results; don't invent any.`;

export interface RoutineLearnResult {
  candidates: number;
  proposed: number;
  uses: { counted: number; dropped: number };
  skipped?: "nothing_new" | "allowance" | "budget" | "error";
}

/** Deterministic steps when the model's steps don't hold up. */
const toolSteps = (tools: string[]): RoutineStep[] => tools.map((t) => ({ text: `Use ${t.replace(/_/g, " ")}`, tool: t }));

export async function proposeRoutineFrom(deps: LlmDeps & { proactiveBudgetUsd?: number }, c: RoutineCandidate, now: Date): Promise<"proposed" | "duplicate" | "allowance" | "budget"> {
  const { db } = deps;
  const turns = c.turns.map((t) => `[${t.userMessageId}] ${t.userText.replace(/\s+/g, " ").slice(0, 600)}`).join("\n");
  const user = `Tools, in order: ${c.tools.join(" → ")}\n\nThe user's messages in those turns (${c.turns.length}):\n${untrusted("the user's own chat messages", turns)}`;
  const profile = await getProfile(db);
  const dayStart = localToDate(localDate(now, profile.timezone), "00:00", profile.timezone);
  const route = ROUTES.classify;
  if ((await spendSince(db, dayStart, PROACTIVE_ROUTES)) + worstCaseUsd(route, Math.ceil(user.length / 3) + 800) > (deps.proactiveBudgetUsd ?? 0.5)) return "allowance";
  if ((await budgetLeft(db, now, deps.dailyBudgetUsd)) <= 0) return "budget";

  const out = await structured({ ...deps, now: () => now }, { route, routeName: "routine_propose", system: SYSTEM, user, schema: RoutineSchema });
  const allowed = new Set(c.tools);
  let steps: RoutineStep[] = out.steps.map((s) => ({ text: s.text, ...(s.tool && allowed.has(s.tool) && { tool: s.tool }) }));
  if (!steps.some((s) => s.tool)) steps = toolSteps(c.tools);
  const quoteMsg = c.turns.find((t) => t.userMessageId === c.quoteMessageId);
  const r = await proposeRoutine(
    db,
    {
      name: out.name,
      whenToUse: out.when_to_use,
      triggers: out.triggers,
      steps,
      origin: c.origin,
      signature: c.signature,
      quote: quoteMsg ? quoteMsg.userText.replace(/\s+/g, " ").slice(0, 200) : null,
      sourceMessageIds: c.turns.map((t) => t.userMessageId),
      sourceTraceIds: c.turns.map((t) => t.traceId),
    },
    now,
  );
  return r.outcome === "duplicate" ? "duplicate" : "proposed";
}

/**
 * The background pass: credit routine uses (code), find candidates (code), and propose at most one
 * per run (one cheap-model call, inside the background allowance).
 */
export async function learnRoutines(deps: LlmDeps & { proactiveBudgetUsd?: number }, now = (deps.now ?? (() => new Date()))()): Promise<RoutineLearnResult> {
  const { db } = deps;
  const uses = await settleRoutineUses(db, now);
  const turns = await recentChatTurns(db, new Date(now.getTime() - 30 * 86_400_000));
  const candidates = findRoutineCandidates(turns, await knownRoutineSignatures(db), now);
  const result: RoutineLearnResult = { candidates: candidates.length, proposed: 0, uses };
  const next = candidates[0];
  if (!next) return { ...result, skipped: "nothing_new" };
  try {
    const r = await proposeRoutineFrom(deps, next, now);
    if (r === "proposed") result.proposed++;
    if (r === "allowance" || r === "budget") result.skipped = r;
  } catch (err) {
    result.skipped = err instanceof BudgetExceededError ? "budget" : "error";
  }
  return result;
}
