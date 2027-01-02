/**
 * The runner: what actually does a background task (the agent loop with the task's own short
 * context). The engine (engine.ts) owns queueing, budget, status, delivery and schedules; a runner
 * only works on one task and reports back.
 *
 * Contract for implementations:
 * - Stop when `signal` aborts (the owner pressed Stop); whatever it returns afterwards is ignored
 *   except `costUsd`.
 * - Stay under `maxCostUsd` (the amount the engine reserved for this run) and record usage as usual
 *   (route TASK_USAGE_ROUTE, or SCHEDULED_TASK_USAGE_ROUTE for scheduled runs, which counts against
 *   the background allowance via PROACTIVE_ROUTES).
 * - `onStep` / `onNowLine` are fire-and-forget; the engine saves them in order and pushes them live.
 * - Return `quiet: true` (result null) when there is nothing to report (NO_REPLY); the engine then
 *   delivers nothing. `error` = the run failed (the engine marks the task failed).
 */
import type { AgentTask, Schedule, TaskStep } from "@steward/core";

export interface TaskRunInput {
  task: AgentTask;
  /** The schedule this run belongs to (instruction, tier, baseline when reportOnlyChanges). */
  schedule?: Schedule;
  signal: AbortSignal;
  onStep(step: TaskStep): void;
  onNowLine(text: string): void;
  /** The most this run may spend (USD): what the engine reserved against the limits. */
  maxCostUsd: number;
  /** Scheduled (proactive) run vs started by the owner (chat, dashboard, "Run now"). */
  proactive: boolean;
}

export interface TaskRunOutput {
  result: string | null;
  quiet: boolean;
  costUsd: number;
  error?: string;
}

export type TaskRunner = (input: TaskRunInput) => Promise<TaskRunOutput>;

/** Usage routes for task runs (the runner records its own usage). */
export const TASK_USAGE_ROUTE = "task";
export const SCHEDULED_TASK_USAGE_ROUTE = "task_scheduled";

export const RUNNER_MISSING = "Task runner not installed yet";

/** Placeholder until the real runner lands: every run fails with a clear message and costs nothing. */
export const stubRunner: TaskRunner = async () => ({ result: null, quiet: false, costUsd: 0, error: RUNNER_MISSING });
