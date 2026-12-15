import { and, desc, eq } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type PlanPriority, checkIns, dayPlans } from "../db/schema.ts";

export type DayPlan = typeof dayPlans.$inferSelect;

export async function latestPlan(db: DB, day: string): Promise<DayPlan | null> {
  const [row] = await db.select().from(dayPlans).where(eq(dayPlans.date, day)).orderBy(desc(dayPlans.version)).limit(1);
  return row ?? null;
}

/** Each (re)plan is a new version, so the history of how the day changed is kept. */
export async function savePlan(
  db: DB,
  day: string,
  plan: { priorities: PlanPriority[]; queue?: PlanPriority[]; rationale?: string | null },
): Promise<DayPlan> {
  const prev = await latestPlan(db, day);
  const [row] = await db
    .insert(dayPlans)
    .values({
      date: day,
      version: (prev?.version ?? 0) + 1,
      priorities: plan.priorities.slice(0, 5),
      queue: (plan.queue ?? []).slice(0, 10),
      rationale: plan.rationale ?? null,
    })
    .returning();
  return row!;
}

export type CheckIn = typeof checkIns.$inferSelect;

export async function saveCheckIn(
  db: DB,
  input: { date: string; kind: "morning" | "evening"; energy?: number | null; mood?: number | null; text?: string | null; parsed?: Record<string, unknown> },
): Promise<CheckIn> {
  const [row] = await db.insert(checkIns).values(input).returning();
  return row!;
}

export async function checkInFor(db: DB, day: string, kind: "morning" | "evening"): Promise<CheckIn | null> {
  const [row] = await db
    .select()
    .from(checkIns)
    .where(and(eq(checkIns.date, day), eq(checkIns.kind, kind)))
    .orderBy(desc(checkIns.createdAt))
    .limit(1);
  return row ?? null;
}
