/**
 * `npm run eval -- --dashboard-config`: build the eval client from the AI settings saved in the
 * dashboard (Connectors → AI model), exactly as the server does. Reads DATABASE_URL and APP_SECRET
 * (from the environment or .env); only reads the database (no migrations) and never prints secrets.
 */
import { type ClaudeClient, createClaudeClient } from "@steward/brain";
import { connect } from "@steward/core";
import { RuntimeConfig } from "../../apps/server/src/config.ts";
import { IntegrationStore } from "../../apps/server/src/integrations/store.ts";

export async function dashboardClient(): Promise<{ client: ClaudeClient; provider: string; chatModel?: string }> {
  const url = process.env.DATABASE_URL;
  const secret = process.env.APP_SECRET;
  if (!url || !secret) throw new Error("--dashboard-config needs DATABASE_URL and APP_SECRET (in .env or the environment)");
  const database = connect(url);
  try {
    const config = await RuntimeConfig.load(new IntegrationStore(database.db, secret));
    const c = config.get("claude");
    const client = createClaudeClient({
      kind: c.provider,
      awsRegion: c.awsRegion,
      awsProfile: c.awsProfile,
      anthropicApiKey: c.anthropicApiKey,
      bedrockApiKey: c.bedrockApiKey,
      awsAccessKeyId: c.awsAccessKeyId,
      awsSecretAccessKey: c.awsSecretAccessKey,
      model: c.model,
      fastModel: c.fastModel,
      apiKey: c.providerApiKey,
      baseUrl: c.baseUrl,
      inputPricePerM: c.inputPricePerM,
      outputPricePerM: c.outputPricePerM,
    });
    const chatModel = c.provider === "anthropic" || c.provider === "bedrock" ? String(config.get("chat").model) : undefined;
    return { client, provider: String(c.provider), chatModel };
  } finally {
    await database.close();
  }
}
