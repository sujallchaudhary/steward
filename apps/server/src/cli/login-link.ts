/**
 * Print a one-time dashboard sign-in link (valid 1 hour). For first-time setup, before Telegram
 * is linked, or if you've lost access to the bot.
 *   npm run login-link
 *   docker compose exec server node --import tsx apps/server/src/cli/login-link.ts
 */
import { connect } from "@steward/core";
import { fallbackPublicUrl, loadEnv } from "../env.ts";
import { RuntimeConfig } from "../config.ts";
import { createLoginLink } from "../http.ts";
import { IntegrationStore } from "../integrations/store.ts";
import { PublicUrl, explicitAddress } from "../public-url.ts";

const env = loadEnv();
const database = connect(env.DATABASE_URL);
try {
  // Same address as the server would use without a request: explicit, else the one last used, else PUBLIC_URL.
  const store = new IntegrationStore(database.db, env.APP_SECRET);
  const config = await RuntimeConfig.load(store);
  const publicUrl = await PublicUrl.load({ explicit: explicitAddress(config, env.PUBLIC_URL), fallback: fallbackPublicUrl(env), store });
  const link = await createLoginLink(database.db, publicUrl.forBackground(), new Date(), 60 * 60_000);
  console.log(`Open within 1 hour (single use):\n${link}`);
} finally {
  await database.close();
}
