/** Test helpers: an in-process Postgres (PGlite) with migrations applied. */
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { type DB, MIGRATIONS_DIR } from "./db/client.ts";
import * as schema from "./db/schema.ts";

export async function createTestDb(): Promise<{ db: DB; close: () => Promise<void> }> {
  const client = new PGlite({ extensions: { vector } });
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  return { db, close: () => client.close() };
}
