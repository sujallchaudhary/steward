import { asc, eq, inArray } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type GoalHorizon, type GoalStatus, goals } from "../db/schema.ts";
import { resolveId } from "./ids.ts";

export type Goal = typeof goals.$inferSelect;

export interface GoalInput {
  title: string;
  why?: string | null;
  area?: string | null;
  horizon?: GoalHorizon;
  status?: GoalStatus;
  weeklyTargetMin?: number | null;
  targetDate?: string | null;
}

export async function createGoal(db: DB, input: GoalInput): Promise<Goal> {
  const [row] = await db.insert(goals).values(input).returning();
  return row!;
}

export async function updateGoal(db: DB, idOrPrefix: string, patch: Partial<GoalInput>): Promise<Goal> {
  const id = await resolveGoalId(db, idOrPrefix);
  const [row] = await db.update(goals).set(patch).where(eq(goals.id, id)).returning();
  return row!;
}

export async function listGoals(db: DB, statuses: GoalStatus[] = ["active"]): Promise<Goal[]> {
  return db.select().from(goals).where(inArray(goals.status, statuses)).orderBy(asc(goals.createdAt));
}

export async function touchGoal(db: DB, id: string, at: Date): Promise<void> {
  await db.update(goals).set({ lastTouchedAt: at }).where(eq(goals.id, id));
}

export function resolveGoalId(db: DB, idOrPrefix: string): Promise<string> {
  return resolveId(db, goals, goals.id, idOrPrefix);
}
