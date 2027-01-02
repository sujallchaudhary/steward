/**
 * Background tasks ("agent tasks"): one goal the agent works on outside the chat turn. Named
 * `agentTasks` to stay clear of the owner's to-do tasks (services/tasks.ts).
 *
 * Lifecycle: queued → working (→ waiting_approval) → done | failed | stopped. Finished statuses are
 * final: every write below only touches a task that is still open, so a run that returns after the
 * owner pressed Stop can't overwrite "stopped". After a crash, open tasks are failed
 * (`failInterruptedAgentTasks`) and never re-run automatically: their outcome is unknown.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import {
  type AgentTaskOrigin,
  type AgentTaskStatus,
  FINISHED_AGENT_TASK_STATUSES,
  OPEN_AGENT_TASK_STATUSES,
  type TaskStep,
  agentTasks,
} from "../db/schema.ts";
import { NotFoundError, resolveId } from "./ids.ts";

export type AgentTask = typeof agentTasks.$inferSelect;
export type { AgentTaskStatus, AgentTaskOrigin, TaskStep };

export const MAX_TASK_STEPS = 50;
export const RESTARTED_ERROR = "Steward restarted during this task";
const MAX_TITLE = 120;
const MAX_GOAL = 4000;
const MAX_QUOTE = 2000;
const MAX_NOW = 200;
const MAX_LABEL = 200;
const MAX_RESULT = 20_000;
const MAX_ERROR = 1000;

export class AgentTaskError extends Error {}

export interface AgentTaskInput {
  title: string;
  goal: string;
  doneWhen?: string | null;
  origin: AgentTaskOrigin;
  scheduleId?: string | null;
  /** The owner's verbatim words that authorised it. */
  ownerQuote: string;
  sourceMessageId?: number | null;
}

const open = inArray(agentTasks.status, [...OPEN_AGENT_TASK_STATUSES]);

export async function createAgentTask(db: DB, now: Date, input: AgentTaskInput): Promise<AgentTask> {
  const title = input.title?.trim() ?? "";
  const goal = input.goal?.trim() ?? "";
  const ownerQuote = input.ownerQuote?.trim() ?? "";
  if (!title) throw new AgentTaskError("Give the task a short title.");
  if (!goal) throw new AgentTaskError("Say what the task should achieve.");
  if (!ownerQuote) throw new AgentTaskError("A task needs the owner's words that asked for it.");
  if (title.length > MAX_TITLE) throw new AgentTaskError(`Keep the title under ${MAX_TITLE} characters.`);
  if (goal.length > MAX_GOAL) throw new AgentTaskError(`Keep the goal under ${MAX_GOAL} characters.`);
  const [row] = await db
    .insert(agentTasks)
    .values({
      title,
      goal,
      doneWhen: input.doneWhen?.trim() || null,
      origin: input.origin,
      scheduleId: input.scheduleId ?? null,
      ownerQuote: ownerQuote.slice(0, MAX_QUOTE),
      sourceMessageId: input.sourceMessageId ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return row!;
}

export async function getAgentTask(db: DB, idOrPrefix: string): Promise<AgentTask> {
  const id = await resolveId(db, agentTasks, agentTasks.id, idOrPrefix);
  const [row] = await db.select().from(agentTasks).where(eq(agentTasks.id, id));
  if (!row) throw new NotFoundError(`No task with id "${idOrPrefix}"`);
  return row;
}

/** Newest first. `open` = queued / working / waiting for approval; `finished` = done / failed / stopped. */
export async function listAgentTasks(db: DB, opts: { status?: "open" | "finished"; scheduleId?: string; limit?: number } = {}): Promise<AgentTask[]> {
  const statuses = opts.status === "open" ? OPEN_AGENT_TASK_STATUSES : opts.status === "finished" ? FINISHED_AGENT_TASK_STATUSES : undefined;
  return db
    .select()
    .from(agentTasks)
    .where(and(statuses ? inArray(agentTasks.status, [...statuses]) : undefined, opts.scheduleId ? eq(agentTasks.scheduleId, opts.scheduleId) : undefined))
    .orderBy(desc(agentTasks.createdAt))
    .limit(Math.min(Math.max(opts.limit ?? 50, 1), 200));
}

export const isFinished = (t: Pick<AgentTask, "status">) => (FINISHED_AGENT_TASK_STATUSES as readonly string[]).includes(t.status);

/** Move an open task to another open status (working sets started_at once). Null if it already finished. */
export async function setAgentTaskStatus(db: DB, now: Date, id: string, status: (typeof OPEN_AGENT_TASK_STATUSES)[number]): Promise<AgentTask | null> {
  const [row] = await db
    .update(agentTasks)
    .set({ status, updatedAt: now, ...(status === "working" && { startedAt: sql`coalesce(${agentTasks.startedAt}, ${now.toISOString()}::timestamptz)` }) })
    .where(and(eq(agentTasks.id, id), open))
    .returning();
  return row ?? null;
}

/**
 * Add a step, or update the latest step with the same label while it is still running (a runner
 * reports "running" then "ok"/"error" for one label). Keeps the last MAX_TASK_STEPS.
 */
export async function appendAgentTaskStep(db: DB, now: Date, id: string, step: TaskStep): Promise<AgentTask | null> {
  const [cur] = await db.select({ steps: agentTasks.steps }).from(agentTasks).where(and(eq(agentTasks.id, id), open));
  if (!cur) return null;
  const s: TaskStep = { ...step, label: step.label.slice(0, MAX_LABEL), at: step.at || now.toISOString() };
  const steps = [...cur.steps];
  const last = steps.findLastIndex((x) => x.label === s.label);
  if (last >= 0 && steps[last]!.status === "running") steps[last] = s;
  else steps.push(s);
  const [row] = await db
    .update(agentTasks)
    .set({ steps: steps.slice(-MAX_TASK_STEPS), updatedAt: now })
    .where(and(eq(agentTasks.id, id), open))
    .returning();
  return row ?? null;
}

export async function setAgentTaskNowLine(db: DB, now: Date, id: string, text: string | null): Promise<AgentTask | null> {
  const [row] = await db
    .update(agentTasks)
    .set({ nowLine: text?.trim().slice(0, MAX_NOW) || null, updatedAt: now })
    .where(and(eq(agentTasks.id, id), open))
    .returning();
  return row ?? null;
}

export interface AgentTaskFinish {
  status: (typeof FINISHED_AGENT_TASK_STATUSES)[number];
  result?: string | null;
  quiet?: boolean;
  error?: string | null;
  costUsd?: number;
}

/** Finish an open task (final). Null when it had already finished (e.g. stopped meanwhile). */
export async function finishAgentTask(db: DB, now: Date, id: string, f: AgentTaskFinish): Promise<AgentTask | null> {
  const [row] = await db
    .update(agentTasks)
    .set({
      status: f.status,
      result: f.result?.slice(0, MAX_RESULT) ?? null,
      quiet: f.quiet ?? false,
      error: f.error?.slice(0, MAX_ERROR) ?? null,
      ...(f.costUsd !== undefined && { costUsd: f.costUsd }),
      nowLine: null,
      finishedAt: now,
      updatedAt: now,
    })
    .where(and(eq(agentTasks.id, id), open))
    .returning();
  return row ?? null;
}

/** Record what a run cost even if the task already finished (a stopped run still spent money). */
export async function setAgentTaskCost(db: DB, now: Date, id: string, costUsd: number): Promise<void> {
  await db.update(agentTasks).set({ costUsd, updatedAt: now }).where(eq(agentTasks.id, id));
}

/** After a crash: every task still open becomes failed (unknown outcome; never re-run). */
export async function failInterruptedAgentTasks(db: DB, now: Date): Promise<AgentTask[]> {
  return db
    .update(agentTasks)
    .set({ status: "failed", error: RESTARTED_ERROR, nowLine: null, finishedAt: now, updatedAt: now })
    .where(open)
    .returning();
}
