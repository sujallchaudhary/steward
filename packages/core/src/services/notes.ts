/**
 * Second brain: notes (thoughts, ideas, decisions with rationale, learnings, questions) and
 * recall across notes + the whole conversation history, using Postgres full-text search.
 */
import { and, desc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type NoteKind, messages, notes } from "../db/schema.ts";
import { resolveGoalId } from "./goals.ts";
import { resolveId } from "./ids.ts";
import { resolveTaskId } from "./tasks.ts";

export type Note = typeof notes.$inferSelect;

export interface NoteInput {
  kind?: NoteKind;
  title: string;
  body?: string;
  rationale?: string | null;
  tags?: string[];
  goalId?: string | null;
  taskId?: string | null;
  source?: string;
  /** Background task that saved it (source "task"). */
  agentTaskId?: string | null;
  /** Its text overlaps app/web/tool output the task read (warning badge). */
  fromUntrusted?: boolean;
}

const cleanTags = (tags: string[] | undefined) =>
  tags ? [...new Set(tags.map((t) => t.trim().toLowerCase().replace(/^#/, "")).filter(Boolean))].slice(0, 12) : undefined;

export async function createNote(db: DB, input: NoteInput, now = new Date()): Promise<Note> {
  const [row] = await db
    .insert(notes)
    .values({
      ...input,
      createdAt: now,
      updatedAt: now,
      tags: cleanTags(input.tags) ?? [],
      goalId: input.goalId ? await resolveGoalId(db, input.goalId) : null,
      taskId: input.taskId ? await resolveTaskId(db, input.taskId) : null,
    })
    .returning();
  return row!;
}

export async function updateNote(
  db: DB,
  idOrPrefix: string,
  patch: Partial<NoteInput> & { archived?: boolean; archivedReason?: string | null; supersededBy?: string | null },
): Promise<Note> {
  const id = await resolveId(db, notes, notes.id, idOrPrefix);
  const [row] = await db
    .update(notes)
    .set({
      ...patch,
      ...(patch.tags && { tags: cleanTags(patch.tags) }),
      ...(patch.goalId !== undefined && { goalId: patch.goalId ? await resolveGoalId(db, patch.goalId) : null }),
      ...(patch.taskId !== undefined && { taskId: patch.taskId ? await resolveTaskId(db, patch.taskId) : null }),
    })
    .where(eq(notes.id, id))
    .returning();
  return row!;
}

export interface RecallOptions {
  kinds?: NoteKind[];
  tag?: string;
  from?: Date;
  to?: Date;
  limit?: number;
}

/** websearch_to_tsquery accepts natural input: words, "quoted phrases", OR, -exclusions. */
const tsq = (q: string) => sql`websearch_to_tsquery('english', ${q})`;

export async function searchNotes(db: DB, query: string, opts: RecallOptions = {}) {
  const conds: SQL[] = [eq(notes.archived, false)];
  if (query.trim()) conds.push(sql`${notes.search} @@ ${tsq(query)}`);
  if (opts.kinds?.length) conds.push(inArray(notes.kind, opts.kinds));
  if (opts.tag) conds.push(sql`${opts.tag.toLowerCase().replace(/^#/, "")} = any(${notes.tags})`);
  if (opts.from) conds.push(gte(notes.createdAt, opts.from));
  if (opts.to) conds.push(lt(notes.createdAt, opts.to));
  const rank = query.trim() ? sql<number>`ts_rank(${notes.search}, ${tsq(query)})` : sql<number>`0::real`;
  return db
    .select({ note: notes, rank })
    .from(notes)
    .where(and(...conds))
    .orderBy(desc(rank), desc(notes.createdAt))
    .limit(opts.limit ?? 8);
}

/** Past conversation turns matching the query, with a highlighted snippet. */
export async function searchConversation(db: DB, query: string, opts: { from?: Date; to?: Date; limit?: number } = {}) {
  if (!query.trim()) return [];
  const conds: SQL[] = [sql`${messages.search} @@ ${tsq(query)}`];
  if (opts.from) conds.push(gte(messages.createdAt, opts.from));
  if (opts.to) conds.push(lt(messages.createdAt, opts.to));
  return db
    .select({
      id: messages.id,
      role: messages.role,
      createdAt: messages.createdAt,
      snippet: sql<string>`ts_headline('english', ${messages.content}, ${tsq(query)}, 'MaxWords=40, MinWords=15, StartSel=«, StopSel=»')`,
    })
    .from(messages)
    .where(and(...conds))
    .orderBy(desc(sql`ts_rank(${messages.search}, ${tsq(query)})`), desc(messages.createdAt))
    .limit(opts.limit ?? 6);
}
