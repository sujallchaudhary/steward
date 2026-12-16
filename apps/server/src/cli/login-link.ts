/**
 * Print a one-time dashboard sign-in link (valid 1 hour). For first-time setup, before Telegram
 * is linked, or if you've lost access to the bot.
 *   npm run login-link
 *   docker compose exec server node --import tsx apps/server/src/cli/login-link.ts
 */
import { connect } from "@steward/core";
import { loadEnv } from "../env.ts";
import { createLoginLink } from "../http.ts";

const env = loadEnv();
const database = connect(env.DATABASE_URL);
try {
  const link = await createLoginLink(database.db, env.PUBLIC_URL, new Date(), 60 * 60_000);
  console.log(`Open within 1 hour (single use):\n${link}`);
} finally {
  await database.close();
}
