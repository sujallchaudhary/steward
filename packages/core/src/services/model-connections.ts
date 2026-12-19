/**
 * Model connections (Connectors → Models): saved provider accounts. Rows only; encryption, model
 * discovery and checks live in apps/server/src/model-connections.ts. Never deleted: removal sets
 * `removed_at` (soft delete), and removed rows are invisible to every read here.
 */
import { and, asc, eq, isNull } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type ModelCacheEntry, type ModelConnectionStatus, modelConnections } from "../db/schema.ts";

export type ModelConnectionRow = typeof modelConnections.$inferSelect;

export class ModelConnectionError extends Error {}

export async function listModelConnections(db: DB): Promise<ModelConnectionRow[]> {
  return db.select().from(modelConnections).where(isNull(modelConnections.removedAt)).orderBy(asc(modelConnections.createdAt), asc(modelConnections.id));
}

export async function getModelConnection(db: DB, id: string): Promise<ModelConnectionRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await db.select().from(modelConnections).where(and(eq(modelConnections.id, id), isNull(modelConnections.removedAt)));
  return row ?? null;
}

export interface NewModelConnection {
  provider: string;
  label: string;
  fieldsEnc: string | null;
  status?: ModelConnectionStatus;
  error?: string | null;
  checkedAt?: Date | null;
  modelsCache: ModelCacheEntry[];
  modelsSource: "account" | "catalog";
}

export async function createModelConnection(db: DB, c: NewModelConnection, now: Date): Promise<ModelConnectionRow> {
  const [row] = await db
    .insert(modelConnections)
    .values({
      provider: c.provider,
      label: c.label.trim().slice(0, 80) || c.provider,
      fieldsEnc: c.fieldsEnc,
      status: c.status ?? "unchecked",
      error: c.error ?? null,
      checkedAt: c.checkedAt ?? null,
      modelsCache: c.modelsCache,
      modelsSource: c.modelsSource,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return row!;
}

export type ModelConnectionPatch = Partial<Pick<ModelConnectionRow, "label" | "fieldsEnc" | "status" | "error" | "checkedAt" | "modelsCache" | "modelsSource">>;

export async function updateModelConnection(db: DB, id: string, patch: ModelConnectionPatch, now: Date): Promise<ModelConnectionRow> {
  const set: Record<string, unknown> = { ...patch, updatedAt: now };
  if (patch.label !== undefined) set.label = patch.label.trim().slice(0, 80);
  const [row] = await db
    .update(modelConnections)
    .set(set)
    .where(and(eq(modelConnections.id, id), isNull(modelConnections.removedAt)))
    .returning();
  if (!row) throw new ModelConnectionError("No such model connection.");
  return row;
}

/** Soft delete: the row stays (with its encrypted fields) but is never read again. */
export async function removeModelConnection(db: DB, id: string, now: Date): Promise<void> {
  const rows = await db
    .update(modelConnections)
    .set({ removedAt: now, updatedAt: now })
    .where(and(eq(modelConnections.id, id), isNull(modelConnections.removedAt)))
    .returning({ id: modelConnections.id });
  if (!rows.length) throw new ModelConnectionError("No such model connection.");
}
