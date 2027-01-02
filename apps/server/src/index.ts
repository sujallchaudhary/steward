import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { type ChatImage, type ClaudeClient, type OpsContext, type ResearchSearch, type TurnProgress, chatgptFailureOf, embeddingProvider, providerOf, recommendNext, respond, swappableClient, testConnection, unavailableClient } from "@steward/brain";
import { shortId } from "@steward/core";
import { captureLink } from "./capture.ts";
import { connect } from "@steward/core";
import pino from "pino";
import { createBot } from "./bot.ts";
import { fallbackPublicUrl, loadEnv } from "./env.ts";
import { type SystemControl, connectorList, createHttpApp, createLoginLink } from "./http.ts";
import { type GoogleConfig, canWriteCalendar, googleTokenMatches, stewardEventInfo, syncCalendarNow } from "./integrations/google.ts";
import { RECONNECT_CLIENT_CHANGED, sharedGoogleClient } from "./integrations/google-client.ts";
import { IntegrationStore } from "./integrations/store.ts";
import { type JobDeps, onWake, runDigest, runRitual, runWeeklyReview, startJobs } from "./jobs.ts";
import { createNotifier } from "./notifier.ts";
import { EventBus, recordingNotifier } from "./events.ts";
import { decide, sendApprovalRequest } from "./approvals.ts";
import { type BuiltEmbedder, createEmbedder } from "./integrations/embeddings.ts";
import { relatedToNote, semanticSearch } from "@steward/core";
import { createSemanticIndexer, embedderConfigFrom, embeddingUsageRecorder, voiceConfigFrom } from "./ai-models.ts";
import type { KeySource } from "./integrations/key-source.ts";
import { RuntimeConfig } from "./config.ts";
import { TelegramRuntime, validateBotToken } from "./telegram.ts";
import { WhatsAppRuntime } from "./whatsapp.ts";
import { VoiceError, createTranscriber, transcribeVoice } from "./integrations/voice.ts";
import type { Notifier } from "@steward/brain";
import { checkpointIfDue } from "@steward/brain";
import { getProfile } from "@steward/core";
import { recoverApprovals, syncRecallCards } from "@steward/core";
import type { TraceChannel } from "@steward/core";
import { type AlertChannel, Alerts, budgetProblem, currentProblems } from "./alerts.ts";
import { ModelsManager, connectionKeyFor } from "./model-connections.ts";
import { asOwner } from "./chatgpt-plan.ts";
import { createWebData } from "./integrations/webdata.ts";
import { createAppsClient } from "./mcp-client.ts";
import { readFileSync } from "node:fs";
import { UpdateChecker } from "./updates.ts";
import { PublicUrl, explicitAddress } from "./public-url.ts";
import { TaskEngine } from "./tasks/engine.ts";
import { createTaskBudget } from "./tasks/budget.ts";
import { createAgentRunner } from "./tasks/agent-runner.ts";
import { stubRunner } from "./tasks/runner.ts";

const env = loadEnv();
const log = pino({ level: env.LOG_LEVEL });

const database = connect(env.DATABASE_URL);
await database.migrate();
log.info("database migrated");
await recoverApprovals(database.db); // anything interrupted mid-execution becomes "uncertain", never re-run
await syncRecallCards(database.db, new Date()); // takeaways saved before spaced recall existed get their cards

const db = database.db;
const bus = new EventBus();
const store = new IntegrationStore(db, env.APP_SECRET);
// Telegram, Claude, embeddings, Google client, Nace and budgets are managed from the dashboard
// (env vars, if set, still win). Changes apply live: the listeners below rebuild what changed.
const config = await RuntimeConfig.load(store);
const limits = () => config.limits();
// Where Steward is reached: an explicit address (PUBLIC_URL that isn't localhost, or Settings → General),
// else the browser's address per request, else the one the owner last used (public-url.ts).
const publicUrl = await PublicUrl.load({
  explicit: explicitAddress(config, env.PUBLIC_URL),
  fallback: fallbackPublicUrl(env),
  store,
  onError: (err) => log.warn({ err }, "couldn't save the dashboard address"),
});
// "Update available" (Settings → Updates): GitHub's latest release, about once a day unless turned off.
const updates = new UpdateChecker({
  store,
  enabled: () => config.get("updates").check !== "off",
  env: process.env,
  packageVersion: (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version,
  log,
});

let claudeClient: ClaudeClient = unavailableClient("starting");
let researchClient: ClaudeClient | undefined;
let claudeError: string | undefined;
let claudeLabel = "Not configured";
// Connectors → Models: saved provider connections + the active selection (main + fast model) and the
// decision model. The old `claude` / `chat.model` settings are migrated into it once, here.
let models: ModelsManager | undefined;
function buildClaude() {
  if (!models) return;
  const a = models.buildActive();
  claudeClient = a.client;
  claudeError = a.error;
  claudeLabel = a.label;
  // Learning recommendations may use the Claude API's web search when the selection isn't the Claude API.
  researchClient = a.research;
  const logged = JSON.stringify([claudeLabel, claudeError, Boolean(researchClient)]);
  if (logged !== lastAiLog) log.info({ provider: claudeLabel, research: researchClient ? "Claude API" : providerOf(claudeClient).webSearch ? "same" : "unavailable", problem: claudeError }, "ai model");
  lastAiLog = logged;
}
let lastAiLog = "";
let embedderBooted = false;
models = await ModelsManager.load({
  db: database.db,
  secret: env.APP_SECRET,
  config,
  store,
  log,
  dailyBudgetUsd: () => limits().dailyBudgetUsd,
  onChange: () => {
    buildClaude();
    // Embeddings follow the Bedrock connection's AWS settings and reuse connection keys: rebuild (after boot).
    if (embedderBooted) void buildEmbedder();
    bus.emit("models");
  },
});
buildClaude();
/** Stable handle for everything that calls Claude; its target swaps when settings change. */
const client = swappableClient(() => claudeClient);

/**
 * Keys of model connections, reused by embeddings and voice notes when their own key field is empty
 * ("uses the key from your OpenAI connection").
 * Wired to the saved model connections (and provider env keys) via `connectionKeyFor`.
 */
const keySource: KeySource = (provider) => connectionKeyFor(database.db, provider, env.APP_SECRET);

let embedder: BuiltEmbedder | null = null;
let embeddingsError: string | undefined;
async function buildEmbedder() {
  const before = embedder?.model;
  try {
    const base = embedderConfigFrom(config);
    // Titan embeddings reuse the Bedrock connection's AWS settings (the active one, else any), then the legacy section.
    const b = models?.fieldsFor("bedrock") ?? {};
    embedder = createEmbedder({
      ...base,
      claudeProvider: providerOf(claudeClient).kind === "bedrock" ? "bedrock" : "anthropic",
      aws: {
        region: base.aws?.region ?? (b.region || undefined),
        profile: b.profile || base.aws?.profile,
        apiKey: b.apiKey || base.aws?.apiKey,
        accessKeyId: b.accessKeyId || base.aws?.accessKeyId,
        secretAccessKey: b.secretAccessKey || base.aws?.secretAccessKey,
      },
      keySource,
      onUsage: embeddingUsageRecorder(db),
    });
    const p = embedder ? embeddingProvider(embedder.provider) : undefined;
    embeddingsError = embedder && p?.needsKey && !(await embedder.auth()).apiKey ? `Add a ${p.label} API key for embeddings, or connect ${p.label} as a model provider` : undefined;
  } catch (err) {
    embedder = null;
    embeddingsError = err instanceof Error ? err.message : String(err);
  }
  log.info({ embeddings: embedder?.model ?? "off", problem: embeddingsError }, "semantic memory");
  // A new model starts indexing at once (search falls back to keywords until it's done).
  if (embedder && !embeddingsError && embedder.model !== before) void semanticIndexer.run();
}
const semanticIndexer = createSemanticIndexer({ db, embedder: () => (embeddingsError ? null : embedder), limits, log, onProgress: () => bus.emit("all") });
await buildEmbedder();
embedderBooted = true;
const semantic = () => {
  const e = embeddingsError ? null : embedder;
  return e
    ? {
        search: async (q: string, kinds?: Array<"note" | "learning" | "message">) => (await semanticIndexer.assertQueryBudget(), semanticSearch(db, e, q, { kinds })),
        relatedToNote: (id: string) => relatedToNote(db, e.model, id),
      }
    : undefined;
};

const google: GoogleConfig = {
  get clientId() {
    return config.get("google").clientId;
  },
  get clientSecret() {
    return config.get("google").clientSecret;
  },
  get shared() {
    return sharedGoogleClient();
  },
  get learnLaterPlaylist() {
    return config.get("youtube").playlist;
  },
  get publicUrl() {
    return publicUrl.forBackground();
  },
  port: env.PORT,
};

/** Google Calendar access for the chat's calendar tools (writes still go through approvals). */
// Exa search + Firecrawl page reading for the chat's web tools; keys and limits read at call time.
const webData = createWebData({
  db,
  dailyBudgetUsd: () => limits().dailyBudgetUsd,
  exa: () => config.get("exa"),
  firecrawl: () => config.get("firecrawl"),
});

// Connected apps (Steward as an MCP client): tools from the user's other apps, writes via approvals.
const appsClient = createAppsClient({
  db,
  secret: env.APP_SECRET,
  maxTools: () => config.get("apps").maxTools,
  eventsEnabled: () => config.get("apps").events === "on",
  publicUrl: () => publicUrl.forBackground(),
  log,
});

const calendarAccess = {
  sync: async () => {
    const r = await syncCalendarNow(google, store, db, new Date());
    if (r.ok) bus.emit("all");
    return r;
  },
  canWrite: () => canWriteCalendar(google, store),
  stewardEvent: (calendarId: string, eventId: string) => stewardEventInfo(google, store, calendarId, eventId),
};

const captureDeps = {
  db,
  client,
  google,
  store,
  log,
  get dailyBudgetUsd() {
    return limits().dailyBudgetUsd;
  },
};
const capture = (url: string, opts: { note?: string | null; trackId?: string | null; source?: string }) =>
  captureLink(captureDeps, url, { note: opts.note, trackId: opts.trackId, source: opts.source ?? "chat" });
/** Cheap structured calls from button presses (learning session goals). */
const sessionLlm = () => ({ db, client, dailyBudgetUsd: limits().dailyBudgetUsd });
/**
 * Search for learning recommendations, decided per call: Exa, else Firecrawl search. Each search checks
 * the daily cap and records its cost (route "web"); without either, Claude's web_search is the fallback.
 */
const researchSearch = (): ResearchSearch | undefined => {
  const a = webData.available();
  if (a.search) return { source: "Exa", search: (q, o) => webData.search(q, { numResults: o.numResults }) };
  if (a.read) return { source: "Firecrawl", search: (q, o) => webData.searchFirecrawl(q, { numResults: o.numResults }) };
  return undefined;
};
const recommendDeps = () => ({ db, client, researchSearch: researchSearch(), researchClient, dailyBudgetUsd: limits().dailyBudgetUsd });
const recommend = async (trackId: string) => {
  const items = await recommendNext(recommendDeps(), trackId);
  return items.length
    ? `Saved ${items.length} suggestion(s) awaiting approval:\n${items.map((i) => `• ${shortId(i.id)} ${i.type}: ${i.title}${i.estMin ? ` (${i.estMin}m)` : ""}: ${i.reason ?? ""}`).join("\n")}`
    : "No good new resources found this time.";
};

/**
 * What the agent needs on every channel and in background task runs (tasks/agent-runner.ts). Read per
 * call: dashboard changes (chat model, deferred tools, limits) apply to the next message or run.
 */
const agentBase = () => {
  const chatCfg = config.get("chat");
  return {
    db,
    client,
    chatModel: models?.chatModel(),
    deferTools: chatCfg.deferTools === "on",
    dailyBudgetUsd: limits().dailyBudgetUsd,
    capture: async (url: string, o: { note?: string; trackId?: string }) => {
      const c = await capture(url, { note: o.note, trackId: o.trackId });
      return `${c.duplicate ? "Already saved" : "Saved"}: ${shortId(c.item.id)} ${c.item.type} "${c.item.title}"${c.item.estMin ? ` (${c.item.estMin}m)` : ""} → ${c.item.status}${c.trackTitle ? ` in ${c.trackTitle}` : ""}`;
    },
    recommend,
    requestApproval: (id: string, summary: string) => sendApprovalRequest(notifier, db, id, summary),
    semantic: semantic(),
    ops,
    calendar: calendarAccess,
    web: webData,
    apps: appsClient.access,
    // Background tasks and schedules from chat (tools-tasks.ts): launched through the engine.
    tasks: {
      launch: (input: Parameters<TaskEngine["launch"]>[0]) => taskEngine.launch(input),
      stop: (id: string) => taskEngine.stop(id),
      runScheduleNow: (id: string) => taskEngine.runScheduleNow(id),
    },
  };
};

const chat = async (
  text: string,
  meta: { telegramMessageId?: number; channel?: TraceChannel; images?: ChatImage[] } = {},
  /** Dashboard turns only (chat-turns.ts): live progress and the Stop button. Telegram/WhatsApp don't render steps. */
  live?: { onProgress: (e: TurnProgress) => void; signal: AbortSignal },
) => {
  const started = Date.now();
  // The owner's own message: on a ChatGPT plan paused by its usage limit, this is the owner's retry.
  let reply: Awaited<ReturnType<typeof respond>>;
  try {
    reply = await asOwner(() => respond({ ...agentBase(), ...(live && { onProgress: live.onProgress, signal: live.signal }) }, text, meta));
  } catch (err) {
    // A ChatGPT plan failure (usage limit, signed out…) says what to do, on every channel; never "something went wrong".
    const plan = chatgptFailureOf(err);
    if (!plan) throw err;
    log.warn({ kind: plan.kind, code: plan.code }, "chat turn stopped by the ChatGPT plan");
    bus.emit("models");
    if (meta.channel === "dashboard") throw new Error(plan.message);
    return plan.message;
  }
  log.info(
    { ms: Date.now() - started, stop: reply.stopReason, blocked: reply.blocked, costUsd: reply.costUsd, ...reply.usage, trace: reply.traceId },
    "agent replied",
  );
  if (reply.blocked === "budget") void alerts.raise(budgetProblem(limits().dailyBudgetUsd)).catch((err) => log.warn({ err: String(err) }, "budget alert failed"));
  bus.emit("all");
  // Rolling conversation checkpoint, off the hot path: the reply goes out without waiting for it.
  if (!reply.blocked) {
    void checkpointIfDue({ db, client, ...limits() })
      .then((r) => r.saved && log.info({ from: r.saved.fromMessageId, to: r.saved.toMessageId }, "conversation checkpoint"))
      .catch((err) => log.warn({ err: String(err) }, "conversation checkpoint failed"));
  }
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

/** Voice notes from either chat app: settings are read per note, so changes apply at once. */
const transcribeNote = async (audio: Uint8Array, seconds: number) => {
  let transcriber;
  try {
    transcriber = await createTranscriber(voiceConfigFrom(config), { keySource });
  } catch (err) {
    throw new VoiceError(`Voice notes aren't set up correctly: ${err instanceof Error ? err.message : String(err)}`);
  }
  return transcribeVoice({ db, transcriber, dailyBudgetUsd: limits().dailyBudgetUsd }, audio, seconds);
};

const telegram: TelegramRuntime = new TelegramRuntime(
  (token) =>
    createBot({
      token,
      get allowedChatId() {
        return config.get("telegram").chatId;
      },
      linkChat: (code, chatId): Promise<boolean> => telegram.consumeLinkCode(code, chatId),
      transcribe: transcribeNote,
      db,
      log,
      onText: (text, meta) => chat(text, { ...meta, channel: "telegram" }),
      ritual,
      loginLink: () => createLoginLink(db, publicUrl.forBackground()),
      capture: (url, note) => capture(url, { note, source: "telegram" }),
      onChange: () => bus.emit("all"),
      decideApproval: (id, d) => decide({ db, google, store, mcp: appsClient })(id, d),
      llm: sessionLlm,
    }),
  config,
  log,
);
const whatsapp = new WhatsAppRuntime({
  db,
  secret: env.APP_SECRET,
  config,
  log,
  onText: (text, meta) => chat(text, { ...meta, channel: "whatsapp" }),
  loginLink: () => createLoginLink(db, publicUrl.forBackground()),
  ritual,
  transcribe: transcribeNote,
  buttons: { db, tz: async () => (await getProfile(db)).timezone, decideApproval: (id, d) => decide({ db, google, store, mcp: appsClient })(id, d), llm: sessionLlm },
  onChange: () => bus.emit("all"),
});

// Proactive messages go to the channel chosen in Connectors → WhatsApp (falls back to Telegram).
const telegramNotifier = createNotifier(() => telegram.current(), () => config.get("telegram").chatId, log);
const channels: Notifier = {
  async send(text, buttons) {
    const pref = config.get("whatsapp").proactiveChannel;
    const waUp = whatsapp.isOpen();
    const toWhatsApp = pref === "both" || pref === "whatsapp" || (pref === "auto" && waUp);
    const toTelegram = pref === "both" || pref === "telegram" || (pref === "auto" && !waUp);
    const sentWa = toWhatsApp ? await whatsapp.send(text, buttons).catch((err) => (log.error({ err: String(err) }, "whatsapp send failed"), false)) : false;
    return toTelegram || (toWhatsApp && !sentWa) ? telegramNotifier.send(text, buttons) : undefined;
  },
};
const notifier = recordingNotifier(channels, db, bus);

// Failure alerts: once per problem per 24h, never through the channel that's failing, always on the dashboard.
const alertChannels = (): AlertChannel[] => {
  const tg: AlertChannel = {
    name: "telegram",
    send: async (text) => {
      const id = await telegramNotifier.send(text);
      return { delivered: id !== undefined, id };
    },
  };
  const wa: AlertChannel = { name: "whatsapp", send: async (text) => ({ delivered: await whatsapp.send(text) }) };
  return config.get("whatsapp").proactiveChannel === "whatsapp" ? [wa, tg] : [tg, wa];
};
const alerts = new Alerts({ db, log, bus, channels: alertChannels });
const checkProblems = async () => {
  try {
    const found = await currentProblems(
      db,
      {
        telegram: () => telegram.status(),
        whatsapp: () => (config.get("whatsapp").enabled === "on" ? whatsapp.status() : undefined),
        google: async () => {
          const g = await store.get("google");
          if (!g) return null;
          // A sign-in from another client (own ↔ shared) can't be refreshed: ask to reconnect.
          if (g.status === "connected" && g.credentials && !googleTokenMatches(google, g)) return { status: "needs_reconnect", lastError: RECONNECT_CLIENT_CHANGED };
          return { status: g.status, lastError: (g.meta.lastError as string | null | undefined) ?? null };
        },
        dailyBudgetUsd: () => limits().dailyBudgetUsd,
        chatgpt: () => models?.planStatus() ?? null,
      },
      new Date(),
    );
    await alerts.sync(["telegram", "whatsapp", "google", "budget", "chatgpt"], found);
  } catch (err) {
    log.warn({ err: String(err) }, "problem check failed");
  }
};
// Background tasks and schedules (tasks/engine.ts): queue of 2, budget reserved before each run, results
// delivered like other proactive sends (channel router → recordingNotifier). Runs go through the chat
// agent in task mode (tasks/agent-runner.ts), installed right below.
const taskEngine = new TaskEngine({
  db,
  runner: stubRunner,
  // A ChatGPT plan paused by its usage limit starts no runs until a request succeeds again.
  budget: createTaskBudget({ db, limits, paused: () => models?.pausedReason() ?? null }),
  deliver: async (_task, text) => void (await notifier.send(text)),
  alerts,
  bus,
  log,
});
taskEngine.setRunner(createAgentRunner({ agent: agentBase, log }));
await taskEngine.recover(); // tasks open when Steward stopped: failed, never re-run (unknown outcome)

jobDeps = {
  env,
  limits,
  db,
  client,
  notifier,
  store,
  google,
  log,
  get embedder() {
    return embedder ?? undefined;
  },
  semanticIndexer,
  onChange: () => bus.emit("all"),
  alerts,
  apps: appsClient,
  web: webData,
  updates,
  tasks: taskEngine,
  // The decision model chosen under Models (Nace, any model, or the fast model).
  decider: (base, onError) => models!.decider(base, onError),
};

config.onChange(async (section) => {
  if (section === "embeddings") await buildEmbedder();
  if (section === "telegram") await telegram.apply();
  if (section === "whatsapp") await whatsapp.apply();
  void checkProblems();
  bus.emit("all");
});

/** Controls behind the dashboard's settings forms. */
const system: SystemControl = {
  status: () => ({
    claude: { label: claudeLabel, kind: providerOf(claudeClient).kind, ready: !claudeError, error: claudeError, research: Boolean(researchSearch()) || Boolean(researchClient) || providerOf(claudeClient).webSearch },
    embeddings: { model: embedder?.model ?? null, label: embedder?.label, error: embeddingsError },
    telegram: telegram.status(),
    whatsapp: whatsapp.status(),
  }),
  linkTelegram: () => telegram.createLinkCode(),
  linkWhatsApp: (phone) => whatsapp.startLinking(phone),
  unlinkWhatsApp: () => whatsapp.unlink(),
  unlinkTelegram: () => config.update("telegram", { chatId: null }, { internal: true }),
  validateTelegramToken: validateBotToken,
  // The smallest real request: proves the key/credentials, region or base URL, and model access.
  testClaude: async () => {
    if (!models?.selection()) return testConnection(client);
    const r = await models.check();
    if (!r.ok) throw new Error(r.error ?? "The check failed.");
    return `${claudeLabel} answered.`;
  },
};

/** What the agent's ops tools may do on the server (tools-ops.ts): same paths as the dashboard and buttons. */
const ops: OpsContext = {
  ritual: (kind) => ritual(kind),
  decideApproval: (id, d) => decide({ db, google, store, mcp: appsClient })(id, d),
  limits,
  setLimits: async (patch) => (await config.update("limits", patch), config.limits()),
  connections: () => connectorList({ db, env, store, google, config, system, keySource, publicUrl }, new Date()),
  loginLink: () => createLoginLink(db, publicUrl.forBackground()),
  chatModel: () => models!.chatModelInfo(),
  setChatModel: (model) => models!.setChatModel(model),
};

const app = createHttpApp({
  db,
  env,
  store,
  google,
  log,
  chat: (text, images, live) => chat(text, { channel: "dashboard", ...(images?.length && { images }) }, live),
  capture: (url, note) => capture(url, { note, source: "dashboard" }),
  recommend: (trackId) => recommendNext(recommendDeps(), trackId),
  llm: sessionLlm,
  semanticModel: () => embedder?.model,
  ritual,
  bus,
  requestApproval: (id, summary) => sendApprovalRequest(notifier, db, id, summary),
  decideApproval: decide({ db, google, store, mcp: appsClient }),
  onWake: () => (jobDeps ? onWake(jobDeps) : Promise.resolve("not ready")),
  webDist: fileURLToPath(new URL("../../web/dist", import.meta.url)),
  config,
  system,
  alerts,
  apps: appsClient,
  updates,
  keySource,
  semanticIndexer,
  models,
  publicUrl,
  tasks: taskEngine,
});
const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => {
  const e = publicUrl.explicit();
  log.info(e ? `http listening on :${info.port} (${e.url}, from ${e.source === "env" ? "PUBLIC_URL" : "Settings"})` : `http listening on :${info.port} (address detected from the browser; last used ${publicUrl.lastSeen()?.origin ?? "none yet"})`);
});

const boss = await startJobs(jobDeps);
await telegram.apply();
await whatsapp.apply(); // reconnects a linked device on every start
// The selected model gets one tiny check at startup (non-blocking; the result shows on Models).
models.checkInBackground();
// Status-based problems (bot stopped, WhatsApp logged out, Google revoked, spend cap): every minute.
await checkProblems();
const problemTimer = setInterval(() => void checkProblems(), 60_000);

// First run: no Telegram chat to send /login from, so print a sign-in link (also: npm run login-link).
if (!config.get("telegram").chatId && config.get("whatsapp").enabled !== "on") {
  const link = await createLoginLink(db, publicUrl.forBackground(), new Date(), 60 * 60_000);
  log.warn(`Set up Steward in the dashboard (link valid for 1 hour, single use): ${link}`);
}

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  clearInterval(problemTimer);
  log.info({ signal }, "shutting down");
  await publicUrl.flush().catch(() => {});
  taskEngine.abortAll(); // open tasks are marked failed at the next start
  await telegram.stop();
  await whatsapp.stop();
  await boss.stop({ graceful: true, timeout: 10_000 }).catch(() => {});
  server.close();
  await database.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
