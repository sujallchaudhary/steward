import { sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { DB } from "../db/client.ts";

/** Short, LLM-friendly display id (first 8 hex chars of a uuid). */
export const shortId = (id: string) => id.slice(0, 8);

export class AmbiguousIdError extends Error {}
export class NotFoundError extends Error {}

/**
 * Resolve a full uuid or a unique prefix (>= 4 chars) to a full id.
 * The LLM sees short ids; this maps them back safely.
 */
export async function resolveId(db: DB, table: PgTable, idCol: PgColumn, idOrPrefix: string): Promise<string> {
  const p = idOrPrefix.trim().toLowerCase();
  if (!/^[0-9a-f-]{4,36}$/.test(p)) throw new NotFoundError(`Invalid id "${idOrPrefix}"`);
  const rows = await db
    .select({ id: idCol })
    .from(table)
    .where(sql`${idCol}::text like ${p + "%"}`)
    .limit(2);
  if (rows.length === 0) throw new NotFoundError(`No record with id "${idOrPrefix}"`);
  if (rows.length > 1) throw new AmbiguousIdError(`Id "${idOrPrefix}" is ambiguous; use more characters`);
  return rows[0]!.id as string;
}
