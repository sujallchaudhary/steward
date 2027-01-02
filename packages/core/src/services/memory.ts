/**
 * What Steward remembers about the user: typed memories (facts, preferences, people, routines,
 * plans, patterns) stored in `insights`. Confirmed, current memories are loaded into every
 * conversation; the rest stays searchable and auditable.
 *
 * Ideas from nod's memory (https://github.com/n8n-io/nod), written independently:
 *  - corrections never delete: the old memory is retired with a reason and a link to its replacement
 *  - a repeat adds evidence instead of a duplicate
 *  - memories inferred in the background wait for the user's OK (nod saves them silently)
 *  - a model-free maintenance pass expires, de-duplicates and drops stale suggestions
 */
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type InsightEvidence, type MemoryKind, type RetireReason, insights, jobCursors, messages } from "../db/schema.ts";
import { containsSecret } from "./guardrails.ts";
import { resolveId } from "./ids.ts";

export type Memory = typeof insights.$inferSelect;
/**
 * user_model = a weekly "picture of you" hypothesis (brain/src/user-model.ts): a proposal like reflection.
 * task = saved by a background task (owner decision: confirmed without a quote, tagged with the task id).
 */
export type MemorySource = "stated" | "reflection" | "weekly_review" | "dashboard" | "user_model" | "task";

const MAX_TEXT = 400;
const MAX_SOURCES = 10;
/** Suggestions nobody answered within this window are dropped by maintenance. */
const PROPOSAL_TTL_DAYS = 30;

/** Text equality that ignores case, punctuation and spacing ("Prefers calls after 4pm." = "prefers calls after 4 pm"). */
export const normaliseMemory = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export class MemoryError extends Error {}

export interface RememberInput {
  text: string;
  kind?: MemoryKind;
  source: MemorySource;
  /** The user's own words (verbatim). Required for stated and reflection memories by the callers. */
  quote?: string | null;
  sourceMessageIds?: number[];
  /** Id (or 8-char prefix) of the memory this one corrects. */
  replaces?: string | null;
  expiresAt?: Date | null;
  /** Code-computed evidence (picture-of-you hypotheses). */
  evidence?: string | null;
  evidenceItems?: InsightEvidence[] | null;
  /** Background task that saved it (source "task"). */
  agentTaskId?: string | null;
  /** Its text overlaps app/web/tool output the task read (warning badge). */
  fromUntrusted?: boolean;
}

export interface RememberResult {
  memory: Memory;
  outcome: "added" | "reinforced" | "replaced" | "proposed";
  replaced?: Memory;
}

export async function resolveMemoryId(db: DB, idOrPrefix: string): Promise<string> {
  return resolveId(db, insights, insights.id, idOrPrefix);
}

/**
 * Remember something about the user. Stated/dashboard memories are confirmed right away;
 * reflection memories become suggestions the user confirms. A repeat reinforces the existing memory.
 */
export async function remember(db: DB, input: RememberInput, now = new Date()): Promise<RememberResult> {
  const text = input.text.trim().replace(/\s+/g, " ").slice(0, MAX_TEXT);
  if (text.length < 3) throw new MemoryError("memory text is empty");
  if (containsSecret(text) || (input.quote && containsSecret(input.quote))) {
    throw new MemoryError("That looks like a password, key or card number. Secrets are never stored in memory.");
  }
  const status = input.source === "reflection" || input.source === "weekly_review" || input.source === "user_model" ? "proposed" : "confirmed";
  const sources = [...new Set(input.sourceMessageIds ?? [])].slice(0, MAX_SOURCES);

  const active = await db.select().from(insights).where(inArray(insights.status, ["proposed", "confirmed"]));
  const same = active.find((m) => normaliseMemory(m.text) === normaliseMemory(text));
  if (same) {
    const [memory] = await db
      .update(insights)
      .set({
        evidenceCount: same.evidenceCount + 1,
        sourceMessageIds: [...new Set([...same.sourceMessageIds, ...sources])].slice(-MAX_SOURCES),
        quote: same.quote ?? input.quote ?? null,
        // Saying it yourself confirms a pending suggestion.
        ...(same.status === "proposed" && status === "confirmed" && { status: "confirmed" as const, validFrom: now }),
      })
      .where(eq(insights.id, same.id))
      .returning();
    return { memory: memory!, outcome: "reinforced" };
  }

  let target: Memory | undefined;
  if (input.replaces) {
    const id = await resolveMemoryId(db, input.replaces);
    target = active.find((m) => m.id === id && m.status === "confirmed");
    if (!target) throw new MemoryError(`Memory "${input.replaces}" isn't a current memory, so it can't be replaced`);
  }

  const [memory] = await db
    .insert(insights)
    .values({
      text,
      kind: input.kind ?? "fact",
      status,
      source: input.source,
      quote: input.quote?.slice(0, 400) ?? null,
      sourceMessageIds: sources,
      replacesId: target?.id ?? null,
      expiresAt: input.expiresAt ?? null,
      evidence: input.evidence?.slice(0, 500) ?? null,
      evidenceItems: input.evidenceItems ?? null,
      agentTaskId: input.agentTaskId ?? null,
      fromUntrusted: input.fromUntrusted ?? false,
      validFrom: now,
      createdAt: now,
    })
    .returning();
  if (target && status === "confirmed") {
    const replaced = await retireMemory(db, target.id, "superseded", now, memory!.id);
    return { memory: memory!, outcome: "replaced", replaced };
  }
  return { memory: memory!, outcome: status === "proposed" ? "proposed" : "added" };
}

/** Confirm or reject a suggestion. Confirming a correction retires what it replaces. */
export async function decideMemory(db: DB, idOrPrefix: string, decision: "confirm" | "reject", now = new Date()): Promise<Memory> {
  const id = await resolveMemoryId(db, idOrPrefix);
  const [row] = await db
    .update(insights)
    .set(decision === "confirm" ? { status: "confirmed", validFrom: now } : { status: "rejected" })
    .where(and(eq(insights.id, id), inArray(insights.status, ["proposed", "confirmed"])))
    .returning();
  if (!row) throw new MemoryError("That memory isn't waiting for a decision");
  if (decision === "confirm" && row.replacesId) {
    const [old] = await db.select().from(insights).where(eq(insights.id, row.replacesId));
    if (old?.status === "confirmed") await retireMemory(db, old.id, "superseded", now, row.id);
  }
  return row;
}

/** Stop loading a memory (it stays in the archive with the reason). Never deletes. */
export async function retireMemory(db: DB, idOrPrefix: string, reason: RetireReason, now = new Date(), supersededBy?: string): Promise<Memory> {
  const id = await resolveMemoryId(db, idOrPrefix);
  const [row] = await db
    .update(insights)
    .set({ status: "expired", validTo: now, retiredReason: reason, supersededBy: supersededBy ?? null })
    .where(eq(insights.id, id))
    .returning();
  if (!row) throw new MemoryError("memory not found");
  return row;
}

export async function restoreMemory(db: DB, idOrPrefix: string, now = new Date()): Promise<Memory> {
  const id = await resolveMemoryId(db, idOrPrefix);
  const [row] = await db
    .update(insights)
    .set({
      status: "confirmed",
      validTo: null,
      retiredReason: null,
      supersededBy: null,
      validFrom: now,
      // A restored plan whose end date has passed would stay hidden; restoring means "still true".
      expiresAt: sql`case when ${insights.expiresAt} <= ${now} then null else ${insights.expiresAt} end`,
    })
    .where(eq(insights.id, id))
    .returning();
  if (!row) throw new MemoryError("memory not found");
  return row;
}

/** Editing keeps history: the edit is a new memory that supersedes the old one. */
export async function editMemory(db: DB, idOrPrefix: string, patch: { text?: string; kind?: MemoryKind; expiresAt?: Date | null }, now = new Date()) {
  const id = await resolveMemoryId(db, idOrPrefix);
  const [old] = await db.select().from(insights).where(eq(insights.id, id));
  if (!old || old.status !== "confirmed") throw new MemoryError("Only current memories can be edited");
  if (patch.text === undefined || normaliseMemory(patch.text) === normaliseMemory(old.text)) {
    const [row] = await db
      .update(insights)
      .set({ ...(patch.kind && { kind: patch.kind }), ...(patch.expiresAt !== undefined && { expiresAt: patch.expiresAt }) })
      .where(eq(insights.id, id))
      .returning();
    return row!;
  }
  const r = await remember(
    db,
    { text: patch.text, kind: patch.kind ?? old.kind, source: "dashboard", quote: old.quote, replaces: id, expiresAt: patch.expiresAt ?? old.expiresAt },
    now,
  );
  return r.memory;
}

/** Confirmed memories that are true now: loaded into every conversation. */
export async function currentMemories(db: DB, now = new Date(), limit = 200): Promise<Memory[]> {
  return db
    .select()
    .from(insights)
    .where(
      and(
        eq(insights.status, "confirmed"),
        or(isNull(insights.validTo), gt(insights.validTo, now)),
        or(isNull(insights.expiresAt), gt(insights.expiresAt, now)),
      ),
    )
    .orderBy(asc(insights.kind), desc(insights.evidenceCount), asc(insights.createdAt))
    .limit(limit);
}

export async function pendingMemories(db: DB): Promise<Memory[]> {
  return db.select().from(insights).where(eq(insights.status, "proposed")).orderBy(asc(insights.createdAt));
}

/**
 * Retired and rejected memories, newest first. Memories past their end date count as archived
 * right away (shown as expired), even before the nightly upkeep marks them.
 */
export async function memoryArchive(db: DB, now = new Date(), limit = 200): Promise<Memory[]> {
  const pastEnd = and(eq(insights.status, "confirmed"), or(lte(insights.expiresAt, now), lte(insights.validTo, now)));
  const rows = await db
    .select()
    .from(insights)
    .where(or(inArray(insights.status, ["expired", "rejected"]), pastEnd))
    .orderBy(desc(sql`coalesce(${insights.validTo}, ${insights.expiresAt}, ${insights.createdAt})`))
    .limit(limit);
  return rows.map((m) =>
    m.status === "confirmed"
      ? { ...m, status: "expired" as const, retiredReason: m.retiredReason ?? ("expired" as const), validTo: m.validTo ?? m.expiresAt }
      : m,
  );
}

/**
 * Model-free upkeep: expire dated memories, merge exact duplicates (keeping the better-supported
 * one), and drop suggestions nobody answered in 30 days.
 */
export async function maintainMemory(db: DB, now = new Date()): Promise<{ expired: number; merged: number; stale: number }> {
  const expired = await db
    .update(insights)
    .set({ status: "expired", validTo: now, retiredReason: "expired" })
    .where(and(eq(insights.status, "confirmed"), lte(insights.expiresAt, now)))
    .returning({ id: insights.id });

  const stale = await db
    .update(insights)
    .set({ status: "expired", validTo: now, retiredReason: "stale" })
    .where(and(eq(insights.status, "proposed"), lt(insights.createdAt, new Date(now.getTime() - PROPOSAL_TTL_DAYS * 86_400_000))))
    .returning({ id: insights.id });

  let merged = 0;
  const groups = new Map<string, Memory[]>();
  for (const m of await currentMemories(db, now, 10_000)) {
    const k = normaliseMemory(m.text);
    groups.set(k, [...(groups.get(k) ?? []), m]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [keep, ...rest] = [...group].sort((a, b) => b.evidenceCount - a.evidenceCount || a.createdAt.getTime() - b.createdAt.getTime());
    await db
      .update(insights)
      .set({
        evidenceCount: group.reduce((n, m) => n + m.evidenceCount, 0),
        sourceMessageIds: [...new Set(group.flatMap((m) => m.sourceMessageIds))].slice(-MAX_SOURCES),
      })
      .where(eq(insights.id, keep!.id));
    for (const m of rest) await retireMemory(db, m.id, "duplicate", now, keep!.id);
    merged += rest.length;
  }
  return { expired: expired.length, merged, stale: stale.length };
}

// ---------- Background pass bookkeeping ----------
export async function getCursor(db: DB, name: string): Promise<number> {
  const [row] = await db.select().from(jobCursors).where(eq(jobCursors.name, name));
  return row?.cursor ?? 0;
}

export async function setCursor(db: DB, name: string, cursor: number): Promise<void> {
  await db.insert(jobCursors).values({ name, cursor }).onConflictDoUpdate({ target: jobCursors.name, set: { cursor, updatedAt: sql`now()` } });
}

/** The user's messages after a cursor, oldest first, skipping very recent ones (the conversation may still be going). */
export async function userMessagesAfter(db: DB, cursor: number, opts: { before: Date; limit?: number }) {
  return db
    .select({ id: messages.id, content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.role, "user"), gt(messages.id, cursor), lt(messages.createdAt, opts.before)))
    .orderBy(asc(messages.id))
    .limit(opts.limit ?? 40);
}

/** A stretch of conversation around one message (for "what exactly did I say then?"). */
export async function conversationAround(db: DB, messageId: number, radius = 5) {
  const r = Math.max(1, Math.min(radius, 15));
  return db
    .select({ id: messages.id, role: messages.role, content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .where(and(gt(messages.id, messageId - r - 1), lt(messages.id, messageId + r + 1)))
    .orderBy(asc(messages.id));
}
