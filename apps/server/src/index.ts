import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { serve } from "@hono/node-server";
import { recommendNext, respond } from "@steward/brain";
import { shortId } from "@steward/core";
import { captureLink } from "./capture.ts";
import { connect } from "@steward/core";
import pino from "pino";
import { createBot } from "./bot.ts";
import { loadEnv } from "./env.ts";
import { createHttpApp, createLoginLink } from "./http.ts";
import type { GoogleConfig } from "./integrations/google.ts";
import { IntegrationStore } from "./integrations/store.ts";
import { type JobDeps, onWake, runRitual, runWeeklyReview, startJobs } from "./jobs.ts";
import { createNotifier } from "./notifier.ts";
import { EventBus, recordingNotifier } from "./events.ts";

const env = loadEnv();
const log = pino({ level: env.LOG_LEVEL });

const database = connect(env.DATABASE_URL);
await database.migrate();
log.info("database migrated");

const db = database.db;
const bus = new EventBus();
const client = new Anthropic();
const store = new IntegrationStore(db, env.APP_SECRET);
const google: GoogleConfig = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, publicUrl: env.PUBLIC_URL };

const captureDeps = { db, client, google, store, log, dailyBudgetUsd: env.DAILY_LLM_BUDGET_USD };
const capture = (url: string, opts: { note?: string | null; trackId?: string | null; source?: string }) =>
  captureLink(captureDeps, url, { note: opts.note, trackId: opts.trackId, source: opts.source ?? "chat" });
const recommend = async (trackId: string) => {
  const items = await recommendNext({ db, client, dailyBudgetUsd: env.DAILY_LLM_BUDGET_USD }, trackId);
  return items.length
    ? `Saved ${items.length} suggestion(s) awaiting approval:\n${items.map((i) => `• ${shortId(i.id)} ${i.type}: ${i.title}${i.estMin ? ` (${i.estMin}m)` : ""}: ${i.reason ?? ""}`).join("\n")}`
    : "No good new resources found this time.";
};

const chat = async (text: string, meta: { telegramMessageId?: number } = {}) => {
  const started = Date.now();
  const reply = await respond(
    {
      db,
      client,
      dailyBudgetUsd: env.DAILY_LLM_BUDGET_USD,
      capture: async (url, o) => {
        const c = await capture(url, { note: o.note, trackId: o.trackId });
        return `${c.duplicate ? "Already saved" : "Saved"}: ${shortId(c.item.id)} ${c.item.type} "${c.item.title}"${c.item.estMin ? ` (${c.item.estMin}m)` : ""} → ${c.item.status}${c.trackTitle ? ` in ${c.trackTitle}` : ""}`;
      },
      recommend,
    },
    text,
    meta,
  );
  log.info(
    { ms: Date.now() - started, stop: reply.stopReason, blocked: reply.blocked, costUsd: reply.costUsd, ...reply.usage },
    "agent replied",
  );
  bus.emit("all");
  return reply.text;
};

// The bot needs `ritual`, which needs the notifier, which needs the bot: wire lazily.
let jobDeps: JobDeps | undefined;
const ritual = (kind: "morning" | "evening" | "weekly") =>
  !jobDeps ? Promise.resolve("not ready") : kind === "weekly" ? runWeeklyReview(jobDeps) : runRitual(jobDeps, kind);

const bot = createBot({
  token: env.TELEGRAM_BOT_TOKEN,
  allowedChatId: env.TELEGRAM_ALLOWED_CHAT_ID,
  db,
  log,
  onText: chat,
  ritual,
  loginLink: () => createLoginLink(db, env.PUBLIC_URL),
  capture: (url, note) => capture(url, { note, source: "telegram" }),
  onChange: () => bus.emit("all"),
});
const notifier = recordingNotifier(createNotifier(bot, env.TELEGRAM_ALLOWED_CHAT_ID, log), db, bus);
jobDeps = { env, db, client, notifier, store, google, log, onChange: () => bus.emit("all") };

const app = createHttpApp({
  db,
  env,
  store,
  google,
  log,
  chat: (text) => chat(text),
  capture: (url, note) => capture(url, { note, source: "dashboard" }),
  recommend: (trackId) => recommendNext({ db, client, dailyBudgetUsd: env.DAILY_LLM_BUDGET_USD }, trackId),
  ritual,
  bus,
  onWake: () => (jobDeps ? onWake(jobDeps) : Promise.resolve("not ready")),
  webDist: fileURLToPath(new URL("../../web/dist", import.meta.url)),
  anthropicConfigured: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
});
const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => log.info(`http listening on :${info.port} (${env.PUBLIC_URL})`));

const boss = await startJobs(jobDeps);

if (env.TELEGRAM_ALLOWED_CHAT_ID === undefined) {
  log.warn("TELEGRAM_ALLOWED_CHAT_ID is not set: send the bot any message to learn your chat id");
}
// Telegram problems (bad token, outage) must not take down the dashboard, API or jobs.
bot.start({ onStart: (me) => log.info(`telegram bot @${me.username} polling`) }).catch((err) =>
  log.error({ err: String(err) }, "telegram bot stopped; dashboard, API and jobs keep running"),
);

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
