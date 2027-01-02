/**
 * What background tasks saved on their own (owner decision 2027-01-02: tasks may save memories,
 * routines and notes without a quote). Every such row carries `agent_task_id`; this lists the ones
 * still in use, newest first, with the task's title, for the Memory page's "Saved by tasks" section
 * (one-click retire / archive there). Nothing here writes.
 */
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { agentTasks, insights, notes, routines } from "../db/schema.ts";
import type { Memory } from "./memory.ts";
import type { Note } from "./notes.ts";
import type { Routine } from "./routines.ts";

export interface TaskSaves {
  memories: Memory[];
  routines: Routine[];
  notes: Note[];
  /** Titles of the tasks that saved them (id → title). */
  tasks: Record<string, string>;
}

export async function savedByTasks(db: DB, limit = 200): Promise<TaskSaves> {
  const [m, r, n] = await Promise.all([
    db
      .select()
      .from(insights)
      .where(and(isNotNull(insights.agentTaskId), inArray(insights.status, ["proposed", "confirmed"])))
      .orderBy(desc(insights.createdAt))
      .limit(limit),
    db
      .select()
      .from(routines)
      .where(and(isNotNull(routines.agentTaskId), inArray(routines.status, ["proposed", "active"])))
      .orderBy(desc(routines.createdAt))
      .limit(limit),
    db
      .select()
      .from(notes)
      .where(and(isNotNull(notes.agentTaskId), eq(notes.archived, false)))
      .orderBy(desc(notes.createdAt))
      .limit(limit),
  ]);
  const ids = [...new Set([...m, ...r, ...n].map((x) => x.agentTaskId).filter((x): x is string => Boolean(x)))];
  const rows = ids.length ? await db.select({ id: agentTasks.id, title: agentTasks.title }).from(agentTasks).where(inArray(agentTasks.id, ids)) : [];
  return { memories: m, routines: r, notes: n, tasks: Object.fromEntries(rows.map((t) => [t.id, t.title])) };
}
