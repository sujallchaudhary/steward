import Anthropic from "@anthropic-ai/sdk";
import { serve } from "@hono/node-server";
import { respond } from "@steward/brain";
import { connect } from "@steward/core";
import pino from "pino";
import { createBot } from "./bot.ts";
import { loadEnv } from "./env.ts";
import { createHttpApp } from "./http.ts";

const env = loadEnv();
const log = pino({ level: env.LOG_LEVEL });

const database = connect(env.DATABASE_URL);
await database.migrate();
log.info("database migrated");

const client = new Anthropic();

const bot = createBot({
  token: env.TELEGRAM_BOT_TOKEN,
  allowedChatId: env.TELEGRAM_ALLOWED_CHAT_ID,
  db: database.db,
  log,
  onText: async (text, meta) => {
    const started = Date.now();
    const reply = await respond({ db: database.db, client, dailyBudgetUsd: env.DAILY_LLM_BUDGET_USD }, text, meta);
    log.info(
      { ms: Date.now() - started, stop: reply.stopReason, blocked: reply.blocked, costUsd: reply.costUsd, ...reply.usage },
      "agent replied",
    );
    return reply.text;
  },
});

const server = serve({ fetch: createHttpApp({ db: database.db }).fetch, port: env.PORT }, (info) =>
  log.info(`http listening on :${info.port}`),
);

if (env.TELEGRAM_ALLOWED_CHAT_ID === undefined) {
  log.warn("TELEGRAM_ALLOWED_CHAT_ID is not set: send the bot any message to learn your chat id");
}
void bot.start({ onStart: (me) => log.info(`telegram bot @${me.username} polling`) });

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "shutting down");
  await bot.stop();
  server.close();
  await database.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
