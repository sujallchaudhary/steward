import { and, desc, eq, gte, ilike, inArray, lt, notInArray, or, type SQL } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import {
  taskCompletions,
  type Energy,
  type TaskContext,
  type TaskKind,
  type TaskStatus,
  tasks,
} from "../db/schema.ts";
import { localDate, localToDate } from "../time.ts";
import { advancePast, parseRecurrence } from "../planning/recurrence.ts";
import { getProfile } from "./profile.ts";
import { resolveGoalId, touchGoal } from "./goals.ts";
import { resolveId } from "./ids.ts";
import { touchByName } from "./people.ts";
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

function validateRecurrence(rule: string | null | undefined) {
  if (rule) parseRecurrence(rule); // throws a helpful error on bad syntax
}

export async function createTask(db: DB, input: TaskInput, now = new Date()): Promise<Task> {
  validateRecurrence(input.recurrence);
  const goalId = await normalizeGoal(db, input.goalId);
  const [row] = await db
    .insert(tasks)
    .values({ ...input, goalId: goalId ?? null })
    .returning();
  if (goalId) await touchGoal(db, goalId, now);
  return row!;
}

export async function updateTask(db: DB, idOrPrefix: string, patch: Partial<TaskInput>, now = new Date()): Promise<Task> {
  validateRecurrence(patch.recurrence);
  const id = await resolveTaskId(db, idOrPrefix);
  const goalId = await normalizeGoal(db, patch.goalId);
  const completing = patch.status === "done";
  if (completing) {
    const [existing] = await db.select().from(tasks).where(eq(tasks.id, id));
    if (existing && existing.status !== "done") {
      await db.insert(taskCompletions).values({ taskId: id, title: existing.title, goalId: existing.goalId, completedAt: now });
      // People: finishing a promise or follow-up with someone counts as being in touch with them.
      if (existing.kind !== "task") await touchByName(db, patch.person ?? existing.person, now, "promise");
      const rule = patch.recurrence === undefined ? existing.recurrence : patch.recurrence;
      if (rule) return advanceRecurring(db, existing, rule, patch, now);
    }
  }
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

/**
 * Completing a recurring task records the occurrence and moves the same row to its next date
 * (from its due date / planned day, or from now if it had neither). Missed occurrences are skipped.
 */
async function advanceRecurring(db: DB, task: Task, ruleText: string, patch: Partial<TaskInput>, now: Date): Promise<Task> {
  const tz = (await getProfile(db)).timezone;
  const rule = parseRecurrence(ruleText);
  const anchor = task.dueAt ?? (task.scheduledFor ? localToDate(task.scheduledFor, "12:00", tz) : now);
  const next = advancePast(rule, anchor, now, tz);
  const { status: _ignored, ...rest } = patch;
  const [row] = await db
    .update(tasks)
    .set({
      ...rest,
      ...(rest.goalId !== undefined && { goalId: await normalizeGoal(db, rest.goalId) }),
      status: task.scheduledFor && !task.dueAt ? "scheduled" : "next",
      completedAt: null,
      snoozedUntil: null,
      ...(task.dueAt || !task.scheduledFor ? { dueAt: next } : {}),
      ...(task.scheduledFor ? { scheduledFor: localDate(next, tz) } : {}),
    })
    .where(eq(tasks.id, task.id))
    .returning();
  if (row?.goalId) await touchGoal(db, row.goalId, now);
  return row!;
}

/** Everything completed in [from, to), recurring occurrences included. */
export async function completionsBetween(db: DB, from: Date, to: Date) {
  return db
    .select()
    .from(taskCompletions)
    .where(and(gte(taskCompletions.completedAt, from), lt(taskCompletions.completedAt, to)))
    .orderBy(taskCompletions.completedAt);
}
