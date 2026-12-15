import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { serve } from "@hono/node-server";
import { respond } from "@steward/brain";
import { connect } from "@steward/core";
import pino from "pino";
import { createBot } from "./bot.ts";
import { loadEnv } from "./env.ts";
import { createHttpApp, createLoginLink } from "./http.ts";
import type { GoogleConfig } from "./integrations/google.ts";
import { IntegrationStore } from "./integrations/store.ts";
import { type JobDeps, onWake, runRitual, startJobs } from "./jobs.ts";
import { createNotifier } from "./notifier.ts";

const env = loadEnv();
const log = pino({ level: env.LOG_LEVEL });

const database = connect(env.DATABASE_URL);
await database.migrate();
log.info("database migrated");

const db = database.db;
const client = new Anthropic();
const store = new IntegrationStore(db, env.APP_SECRET);
const google: GoogleConfig = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, publicUrl: env.PUBLIC_URL };

const chat = async (text: string, meta: { telegramMessageId?: number } = {}) => {
  const started = Date.now();
  const reply = await respond({ db, client, dailyBudgetUsd: env.DAILY_LLM_BUDGET_USD }, text, meta);
  log.info(
    { ms: Date.now() - started, stop: reply.stopReason, blocked: reply.blocked, costUsd: reply.costUsd, ...reply.usage },
    "agent replied",
  );
  return reply.text;
};

// The bot needs `ritual`, which needs the notifier, which needs the bot: wire lazily.
let jobDeps: JobDeps | undefined;
const ritual = (kind: "morning" | "evening") => (jobDeps ? runRitual(jobDeps, kind) : Promise.resolve("not ready"));

const bot = createBot({
  token: env.TELEGRAM_BOT_TOKEN,
  allowedChatId: env.TELEGRAM_ALLOWED_CHAT_ID,
  db,
  log,
  onText: chat,
  ritual,
  loginLink: () => createLoginLink(db, env.PUBLIC_URL),
});
const notifier = createNotifier(bot, env.TELEGRAM_ALLOWED_CHAT_ID, log);
jobDeps = { env, db, client, notifier, store, google, log };

const app = createHttpApp({
  db,
  env,
  store,
  google,
  log,
  chat: (text) => chat(text),
  ritual,
  onWake: () => (jobDeps ? onWake(jobDeps) : Promise.resolve("not ready")),
  webDist: fileURLToPath(new URL("../../web/dist", import.meta.url)),
  anthropicConfigured: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
});
const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => log.info(`http listening on :${info.port} (${env.PUBLIC_URL})`));

const boss = await startJobs(jobDeps);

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
  await boss.stop({ graceful: true, timeout: 10_000 }).catch(() => {});
  server.close();
  await database.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
