import { and, desc, eq, ilike, inArray, notInArray, or, type SQL } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import {
  type Energy,
  type TaskContext,
  type TaskKind,
  type TaskStatus,
  tasks,
} from "../db/schema.ts";
import { localDate } from "../time.ts";
import { resolveGoalId, touchGoal } from "./goals.ts";
import { resolveId } from "./ids.ts";
import { urgency } from "./urgency.ts";

export type Task = typeof tasks.$inferSelect;

export interface TaskInput {
  title: string;
  notes?: string | null;
  kind?: TaskKind;
  status?: TaskStatus;
  dueAt?: Date | null;
  scheduledFor?: string | null;
  estMin?: number | null;
  energy?: Energy | null;
  context?: TaskContext | null;
  person?: string | null;
  /** Full id or short prefix. */
  goalId?: string | null;
  priority?: number;
  recurrence?: string | null;
  snoozedUntil?: Date | null;
  source?: string;
}

async function normalizeGoal(db: DB, goalId: string | null | undefined) {
  if (goalId === undefined) return undefined;
  if (goalId === null) return null;
  return resolveGoalId(db, goalId);
}

export async function createTask(db: DB, input: TaskInput, now = new Date()): Promise<Task> {
  const goalId = await normalizeGoal(db, input.goalId);
  const [row] = await db
    .insert(tasks)
    .values({ ...input, goalId: goalId ?? null })
    .returning();
  if (goalId) await touchGoal(db, goalId, now);
  return row!;
}

export async function updateTask(db: DB, idOrPrefix: string, patch: Partial<TaskInput>, now = new Date()): Promise<Task> {
  const id = await resolveTaskId(db, idOrPrefix);
  const goalId = await normalizeGoal(db, patch.goalId);
  const completing = patch.status === "done";
  const [row] = await db
    .update(tasks)
    .set({
      ...patch,
      ...(goalId !== undefined && { goalId }),
      ...(completing && { completedAt: now }),
      ...(patch.status && patch.status !== "done" && { completedAt: null }),
    })
    .where(eq(tasks.id, id))
    .returning();
  if (row?.goalId && completing) await touchGoal(db, row.goalId, now);
  return row!;
}

export function completeTask(db: DB, idOrPrefix: string, now = new Date()): Promise<Task> {
  return updateTask(db, idOrPrefix, { status: "done" }, now);
}

export function resolveTaskId(db: DB, idOrPrefix: string): Promise<string> {
  return resolveId(db, tasks, tasks.id, idOrPrefix);
}

export interface TaskFilter {
  statuses?: TaskStatus[];
  kinds?: TaskKind[];
  goalId?: string;
  search?: string;
  limit?: number;
}

const OPEN: TaskStatus[] = ["inbox", "next", "scheduled", "waiting"];

export async function listTasks(db: DB, filter: TaskFilter = {}): Promise<Task[]> {
  const conds: SQL[] = [];
  conds.push(filter.statuses?.length ? inArray(tasks.status, filter.statuses) : inArray(tasks.status, OPEN));
  if (filter.kinds?.length) conds.push(inArray(tasks.kind, filter.kinds));
  if (filter.goalId) conds.push(eq(tasks.goalId, await resolveGoalId(db, filter.goalId)));
  if (filter.search) {
    const q = `%${filter.search}%`;
    conds.push(or(ilike(tasks.title, q), ilike(tasks.notes, q), ilike(tasks.person, q))!);
  }
  return db
    .select()
    .from(tasks)
    .where(and(...conds))
    .orderBy(desc(tasks.updatedAt))
    .limit(filter.limit ?? 50);
}

/** Open tasks sorted by urgency (snoozed ones excluded). */
export async function rankedOpenTasks(db: DB, now: Date, tz: string, limit = 15): Promise<Array<Task & { urgency: number }>> {
  const today = localDate(now, tz);
  const rows = await db
    .select()
    .from(tasks)
    .where(notInArray(tasks.status, ["done", "dropped"]))
    .limit(500);
  return rows
    .map((t) => ({ ...t, urgency: urgency(t, now, today) }))
    .filter((t) => Number.isFinite(t.urgency))
    .sort((a, b) => b.urgency - a.urgency)
    .slice(0, limit);
}
