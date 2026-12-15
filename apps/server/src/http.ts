import { sql } from "drizzle-orm";
import { Hono } from "hono";
import type { DB } from "@steward/core";

export function createHttpApp(deps: { db: DB }) {
  const app = new Hono();

  app.get("/health", async (c) => {
    try {
      await deps.db.execute(sql`select 1`);
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false, error: "database unreachable" }, 503);
    }
  });

  return app;
}
