/**
 * `npm run eval -- --dashboard-config`: build the eval client from the AI model selected in the
 * dashboard (Connectors → Models), exactly as the server does. Reads DATABASE_URL and APP_SECRET
 * (from the environment or .env); never prints secrets. Note: loading runs the one-time migration of
 * old settings if the server hasn't yet (it writes only the model connection and selection).
 */
import { type ClaudeClient, providerOf } from "@steward/brain";
import { connect } from "@steward/core";
import { RuntimeConfig } from "../../apps/server/src/config.ts";
import { IntegrationStore } from "../../apps/server/src/integrations/store.ts";
import { ModelsManager } from "../../apps/server/src/model-connections.ts";

export async function dashboardClient(): Promise<{ client: ClaudeClient; provider: string; chatModel?: string }> {
  const url = process.env.DATABASE_URL;
  const secret = process.env.APP_SECRET;
  if (!url || !secret) throw new Error("--dashboard-config needs DATABASE_URL and APP_SECRET (in .env or the environment)");
  const database = connect(url);
  try {
    const store = new IntegrationStore(database.db, secret);
    const config = await RuntimeConfig.load(store);
    const models = await ModelsManager.load({ db: database.db, secret, config, store });
    const { client, error } = models.buildActive();
    if (error && !models.selection()) throw new Error(error);
    return { client, provider: String(providerOf(client).kind), chatModel: models.chatModel() };
  } finally {
    await database.close();
  }
}
