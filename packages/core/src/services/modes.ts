import { and, desc, gt, isNull, lte, or } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type ModeKind, modes } from "../db/schema.ts";

export type Mode = typeof modes.$inferSelect;

/** Active at `now`: already started, not ended, and not past its planned end. */
function activeWhere(now: Date) {
  return and(lte(modes.startedAt, now), isNull(modes.endedAt), or(isNull(modes.until), gt(modes.until, now)));
}

/** The mode in effect right now, or null for normal "available" state. */
export async function currentMode(db: DB, now = new Date()): Promise<Mode | null> {
  const [row] = await db.select().from(modes).where(activeWhere(now)).orderBy(desc(modes.startedAt)).limit(1);
  return row ?? null;
}

export async function endMode(db: DB, now = new Date()): Promise<number> {
  const ended = await db.update(modes).set({ endedAt: now }).where(activeWhere(now)).returning({ id: modes.id });
  return ended.length;
}

/** Start a mode, ending whatever was active. */
export async function setMode(
  db: DB,
  kind: ModeKind,
  opts: { until?: Date | null; note?: string | null; taskId?: string | null; goalId?: string | null; learningItemId?: string | null } = {},
  now = new Date(),
): Promise<Mode> {
  await endMode(db, now);
  const [row] = await db
    .insert(modes)
    .values({
      kind,
      until: opts.until ?? null,
      note: opts.note ?? null,
      startedAt: now,
      taskId: opts.taskId ?? null,
      goalId: opts.goalId ?? null,
      learningItemId: opts.learningItemId ?? null,
    })
    .returning();
  return row!;
}
