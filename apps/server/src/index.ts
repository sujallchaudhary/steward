import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createClaudeClient, providerOf, recommendNext, respond } from "@steward/brain";
import { shortId } from "@steward/core";
import { captureLink } from "./capture.ts";
import { connect } from "@steward/core";
import pino from "pino";
import { createBot } from "./bot.ts";
import { loadEnv } from "./env.ts";
import { createHttpApp, createLoginLink } from "./http.ts";
import type { GoogleConfig } from "./integrations/google.ts";
import { IntegrationStore } from "./integrations/store.ts";
import { type JobDeps, onWake, runDigest, runRitual, runWeeklyReview, startJobs } from "./jobs.ts";
import { createNotifier } from "./notifier.ts";
import { EventBus, recordingNotifier } from "./events.ts";
import { decide, sendApprovalRequest } from "./approvals.ts";
import { createEmbedder } from "./integrations/embeddings.ts";
import { relatedToNote, semanticSearch } from "@steward/core";
import { recoverApprovals } from "@steward/core";

const env = loadEnv();
const log = pino({ level: env.LOG_LEVEL });

const database = connect(env.DATABASE_URL);
await database.migrate();
log.info("database migrated");
await recoverApprovals(database.db); // anything interrupted mid-execution becomes "uncertain", never re-run

const db = database.db;
const bus = new EventBus();
const client = createClaudeClient({ kind: env.STEWARD_PROVIDER, awsRegion: env.AWS_REGION, awsProfile: env.AWS_PROFILE });
// Bedrock has no web_search server tool: learning recommendations may use the Claude API for that one step.
const researchClient =
  env.STEWARD_PROVIDER === "bedrock" && process.env.ANTHROPIC_API_KEY ? createClaudeClient({ kind: "anthropic" }) : undefined;
log.info(
  { provider: providerOf(client).label, research: researchClient ? "Claude API" : providerOf(client).webSearch ? "same" : "unavailable" },
  "claude provider",
);
const store = new IntegrationStore(db, env.APP_SECRET);
const google: GoogleConfig = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, publicUrl: env.PUBLIC_URL };

const captureDeps = { db, client, google, store, log, dailyBudgetUsd: env.DAILY_LLM_BUDGET_USD };
const capture = (url: string, opts: { note?: string | null; trackId?: string | null; source?: string }) =>
  captureLink(captureDeps, url, { note: opts.note, trackId: opts.trackId, source: opts.source ?? "chat" });
const recommend = async (trackId: string) => {
  const items = await recommendNext({ db, client, researchClient, dailyBudgetUsd: env.DAILY_LLM_BUDGET_USD }, trackId);
  return items.length
    ? `Saved ${items.length} suggestion(s) awaiting approval:\n${items.map((i) => `• ${shortId(i.id)} ${i.type}: ${i.title}${i.estMin ? ` (${i.estMin}m)` : ""}: ${i.reason ?? ""}`).join("\n")}`
    : "No good new resources found this time.";
};

const embedder = createEmbedder(env);
const semantic = embedder
  ? {
      search: (q: string, kinds?: Array<"note" | "learning" | "message">) => semanticSearch(db, embedder, q, { kinds }),
      relatedToNote: (id: string) => relatedToNote(db, embedder.model, id),
    }
  : undefined;
log.info({ embeddings: embedder?.model ?? "off" }, "semantic memory");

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
      requestApproval: (id, summary) => sendApprovalRequest(notifier, db, id, summary),
      semantic,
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
const ritual = (kind: "morning" | "evening" | "weekly" | "digest") =>
  !jobDeps
    ? Promise.resolve("not ready")
    : kind === "weekly"
      ? runWeeklyReview(jobDeps)
      : kind === "digest"
        ? runDigest(jobDeps)
        : runRitual(jobDeps, kind);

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
  decideApproval: (id, d) => decide({ db, google, store })(id, d),
});
const notifier = recordingNotifier(createNotifier(bot, env.TELEGRAM_ALLOWED_CHAT_ID, log), db, bus);
jobDeps = { env, db, client, notifier, store, google, log, embedder: embedder ?? undefined, onChange: () => bus.emit("all") };

const app = createHttpApp({
  db,
  env,
  store,
  google,
  log,
  chat: (text) => chat(text),
  capture: (url, note) => capture(url, { note, source: "dashboard" }),
  recommend: (trackId) => recommendNext({ db, client, researchClient, dailyBudgetUsd: env.DAILY_LLM_BUDGET_USD }, trackId),
  ritual,
  bus,
  requestApproval: (id, summary) => sendApprovalRequest(notifier, db, id, summary),
  decideApproval: decide({ db, google, store }),
  onWake: () => (jobDeps ? onWake(jobDeps) : Promise.resolve("not ready")),
  webDist: fileURLToPath(new URL("../../web/dist", import.meta.url)),
  // On Bedrock, AWS credentials can come from many places (profile, role, env); failures show in logs.
  anthropicConfigured: env.STEWARD_PROVIDER === "bedrock" || Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
  providerLabel: providerOf(client).label,
  embeddingsLabel: embedder?.model ?? null,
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
