/**
 * Approval gate for actions that leave Steward (writing to Google Calendar, …).
 * propose → user approves/declines → execute exactly once. Pattern adapted from nod (Apache-2.0).
 */
import { and, desc, eq, gt, inArray, lte } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type ApprovalStatus, approvals } from "../db/schema.ts";
import { resolveId } from "./ids.ts";

export type Approval = typeof approvals.$inferSelect;
export type Executor = (payload: Record<string, unknown>, approval: Approval) => Promise<string>;

export async function proposeApproval(
  db: DB,
  a: { kind: string; summary: string; payload: Record<string, unknown>; ttlMinutes?: number },
  now = new Date(),
): Promise<Approval> {
  const [row] = await db
    .insert(approvals)
    .values({ kind: a.kind, summary: a.summary.slice(0, 1000), payload: a.payload, expiresAt: new Date(now.getTime() + (a.ttlMinutes ?? 360) * 60_000), createdAt: now })
    .returning();
  return row!;
}

export async function setApprovalMessage(db: DB, id: string, telegramMessageId: number | undefined): Promise<void> {
  if (telegramMessageId) await db.update(approvals).set({ telegramMessageId }).where(eq(approvals.id, id));
}

export async function listApprovals(db: DB, statuses: ApprovalStatus[] = ["pending"], limit = 20): Promise<Approval[]> {
  return db.select().from(approvals).where(inArray(approvals.status, statuses)).orderBy(desc(approvals.createdAt)).limit(limit);
}

export class ApprovalError extends Error {}

/**
 * Decide an approval. "approve" claims it atomically (pending → executing) so a double-tap or two
 * open dashboards can never run it twice, then runs the executor and records the outcome.
 */
export async function decideApproval(
  db: DB,
  idOrPrefix: string,
  decision: "approve" | "decline",
  executors: Record<string, Executor>,
  now = new Date(),
): Promise<Approval> {
  const id = await resolveId(db, approvals, approvals.id, idOrPrefix);
  if (decision === "decline") {
    const [row] = await db
      .update(approvals)
      .set({ status: "declined", decidedAt: now })
      .where(and(eq(approvals.id, id), eq(approvals.status, "pending")))
      .returning();
    if (!row) throw new ApprovalError("This request was already handled.");
    return row;
  }
  const [claimed] = await db
    .update(approvals)
    .set({ status: "executing", decidedAt: now })
    .where(and(eq(approvals.id, id), eq(approvals.status, "pending"), gt(approvals.expiresAt, now)))
    .returning();
  if (!claimed) {
    const [cur] = await db.select().from(approvals).where(eq(approvals.id, id));
    if (cur?.status === "pending") {
      await db.update(approvals).set({ status: "expired" }).where(eq(approvals.id, id));
      throw new ApprovalError("This request expired. Ask again for a fresh one.");
    }
    throw new ApprovalError(`This request was already ${cur?.status ?? "handled"}.`);
  }
  const exec = executors[claimed.kind];
  try {
    if (!exec) throw new Error(`no executor for ${claimed.kind}`);
    const result = await exec(claimed.payload, claimed);
    const [row] = await db.update(approvals).set({ status: "executed", result: result.slice(0, 2000), executedAt: new Date() }).where(eq(approvals.id, id)).returning();
    return row!;
  } catch (err) {
    const [row] = await db
      .update(approvals)
      .set({ status: "failed", result: (err instanceof Error ? err.message : String(err)).slice(0, 2000), executedAt: new Date() })
      .where(eq(approvals.id, id))
      .returning();
    return row!;
  }
}

/** On startup: anything interrupted mid-execution is "uncertain" (never re-run blindly); stale pendings expire. */
export async function recoverApprovals(db: DB, now = new Date()): Promise<void> {
  await db.update(approvals).set({ status: "uncertain" }).where(eq(approvals.status, "executing"));
  await db.update(approvals).set({ status: "expired" }).where(and(eq(approvals.status, "pending"), lte(approvals.expiresAt, now)));
}
