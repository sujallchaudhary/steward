/**
 * The real TaskRunner: one background task run through the chat agent's loop in task mode
 * (brain `respondTask`). Installed with `taskEngine.setRunner(createAgentRunner(...))` in index.ts.
 *
 * A run, step by step:
 *  1. Context: the task's own brief (goal, done-when, the owner's words, a schedule's baseline when it
 *     only reports changes) as the user turn, then the usual memory block and state snapshot. No chat
 *     history. SYSTEM_PROMPT and the tool definitions are chat's, byte for byte (shared prompt cache).
 *  2. Model: a schedule's `tier: "fast"` uses the selection's fast model; everything else the main
 *     (chat) model. Usage is recorded on route `task`, or `task_scheduled` for scheduled runs (which
 *     counts against the background allowance).
 *  3. Tools: chat's, minus NOT_FOR_BACKGROUND (those refuse). The app trust check sees only the
 *     stored request (`ownerQuote`, plus a schedule's saved instruction); a change it doesn't cover
 *     files an approval (the owner is notified) and the run carries on without waiting.
 *  4. Progress: tool steps → `onStep`; the current step's label, or the first line of the model's
 *     thinking, → `onNowLine`. `signal` aborts the loop; `maxCostUsd` stops it before a call that
 *     would pass the cap ("Stopped at its cost limit").
 *  5. Result: the final text with tool tags stripped; exactly NO_REPLY = quiet (nothing delivered).
 *     Memories, routines and notes the run saved are listed in a footer. The engine delivers the result
 *     (recordingNotifier); nothing is written to the chat log here.
 */
import { type AgentDeps, COST_LIMIT, NO_REPLY, type TurnProgress, cleanTaskResult, createBackgroundRun, respondTask, runOwnerWords, savesFooter, taskBrief } from "@steward/brain";
import { formatLocalShort, getProfile } from "@steward/core";
import { SCHEDULED_TASK_USAGE_ROUTE, TASK_USAGE_ROUTE, type TaskRunner } from "./runner.ts";

export interface AgentRunnerDeps {
  /** The chat agent's dependencies, built per run (client, chat model, tools' server access, budget). */
  agent: () => Omit<AgentDeps, "onProgress" | "signal" | "now">;
  now?: () => Date;
  log?: { warn(o: object, m?: string): void };
}

const NOW_LINE_MAX = 120;
const usd = (n: number) => `$${n.toFixed(2)}`;

export function createAgentRunner(deps: AgentRunnerDeps): TaskRunner {
  const now = deps.now ?? (() => new Date());
  return async (input) => {
    const { task, schedule, signal } = input;
    const base = deps.agent();
    const run = createBackgroundRun(task);
    const tz = (await getProfile(base.db)).timezone;

    // Progress: steps as they run (label only), and a short "now" line from the step or the thinking.
    let thinking = "";
    let thinkingShown = false;
    let lastNow = "";
    const nowLine = (text: string) => {
      const line = text.replace(/\s+/g, " ").trim().replace(/^[*#>\-\s]+/, "").slice(0, NOW_LINE_MAX);
      if (!line || line === lastNow) return;
      lastNow = line;
      input.onNowLine(line);
    };
    const onProgress = (e: TurnProgress) => {
      if (e.kind === "step") {
        input.onStep({ label: e.label, status: e.status, ...(e.ms !== undefined && { ms: e.ms }), at: now().toISOString() });
        if (e.status === "running") nowLine(e.label);
        thinking = "";
        thinkingShown = false;
      } else if (e.kind === "thinking" && !thinkingShown) {
        thinking += e.delta;
        const nl = thinking.indexOf("\n");
        if (nl > 0 || thinking.length >= NOW_LINE_MAX) {
          nowLine(nl > 0 ? thinking.slice(0, nl) : thinking);
          thinkingShown = true;
        }
      }
    };

    // Approvals the run files still notify the owner (with the task's name); the run doesn't wait for them.
    const requestApproval: AgentDeps["requestApproval"] = base.requestApproval
      ? async (id, summary) => {
          run.approvals++;
          input.onStep({ label: "Asked for your OK", status: "ok", at: now().toISOString() });
          await base.requestApproval!(id, `From the background task "${task.title}":\n${summary}`);
        }
      : undefined;

    const reply = await respondTask(
      { ...base, requestApproval, now, onProgress, signal },
      {
        brief: taskBrief({ task, schedule, lastRunLabel: schedule?.lastRunAt ? formatLocalShort(schedule.lastRunAt, tz) : null }),
        tier: schedule?.tier ?? "main",
        usageRoute: input.proactive ? SCHEDULED_TASK_USAGE_ROUTE : TASK_USAGE_ROUTE,
        maxCostUsd: input.maxCostUsd,
        ownerWords: runOwnerWords(task, schedule),
        background: run,
        proactive: input.proactive,
      },
    );
    const costUsd = reply.costUsd;
    if (reply.aborted || signal.aborted) return { result: null, quiet: false, costUsd };
    const footer = savesFooter(run);
    if (reply.blocked) return { result: null, quiet: false, costUsd, error: reply.text };
    if (reply.stopReason === COST_LIMIT) {
      return { result: null, quiet: false, costUsd, error: `Stopped at its cost limit (${usd(input.maxCostUsd)}) before finishing.${footer ? ` ${footer}.` : ""}` };
    }
    if (reply.stopReason === "tool_use" || reply.stopReason === "tool-calls") {
      return { result: null, quiet: false, costUsd, error: `Ran out of steps before finishing.${footer ? ` ${footer}.` : ""}` };
    }
    if (reply.stopReason === "refusal" || reply.stopReason === "content-filter") return { result: null, quiet: false, costUsd, error: "The model declined this task." };

    const text = cleanTaskResult(reply.text);
    if (text === NO_REPLY) return { result: null, quiet: true, costUsd };
    if (!text) return { result: null, quiet: false, costUsd, error: "The run ended without a result." };
    return { result: footer ? `${text}\n\n${footer}` : text, quiet: false, costUsd };
  };
}
