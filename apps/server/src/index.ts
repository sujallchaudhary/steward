import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { type ChatImage, type ClaudeClient, type OpsContext, type ResearchSearch, createClaudeClient, embeddingProvider, providerOf, recommendNext, respond, swappableClient, testConnection, unavailableClient } from "@steward/brain";
import { shortId } from "@steward/core";
import { captureLink } from "./capture.ts";
import { connect } from "@steward/core";
import pino from "pino";
import { createBot } from "./bot.ts";
import { loadEnv } from "./env.ts";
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
import { type KeySource, noKeySource } from "./integrations/key-source.ts";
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
import { chatModelView } from "./chat-model.ts";
import { createWebData } from "./integrations/webdata.ts";
import { createAppsClient } from "./mcp-client.ts";
import { readFileSync } from "node:fs";
import { UpdateChecker } from "./updates.ts";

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
function buildClaude() {
  const c = config.get("claude");
  try {
    claudeClient = createClaudeClient({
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
      vision: c.images !== "off",
    });
    claudeError =
      c.provider === "anthropic" && !c.anthropicApiKey && !process.env.ANTHROPIC_AUTH_TOKEN
        ? "Add a Claude API key (or sign in on this machine with `ant auth login`)."
        : undefined;
  } catch (err) {
    claudeError = err instanceof Error ? err.message : String(err);
    claudeClient = unavailableClient(claudeError);
  }
  // Learning recommendations search with Exa or Firecrawl when connected; otherwise they fall back to Claude's
  // web_search, which Bedrock and other providers lack: a saved Claude API key is used for that one step.
  researchClient = c.provider !== "anthropic" && c.anthropicApiKey ? createClaudeClient({ kind: "anthropic", anthropicApiKey: c.anthropicApiKey }) : undefined;
  log.info({ provider: providerOf(claudeClient).label, research: researchClient ? "Claude API" : providerOf(claudeClient).webSearch ? "same" : "unavailable", problem: claudeError }, "claude provider");
}
buildClaude();
/** Stable handle for everything that calls Claude; its target swaps when settings change. */
const client = swappableClient(() => claudeClient);

/**
 * Keys of model connections, reused by embeddings and voice notes when their own key field is empty
 * ("uses the key from your OpenAI connection"). Wiring point for the multi-provider model connections:
 * replace with `(p) => connectionKeyFor(db, p)`.
 */
const keySource: KeySource = noKeySource;

let embedder: BuiltEmbedder | null = null;
let embeddingsError: string | undefined;
async function buildEmbedder() {
  const before = embedder?.model;
  try {
    embedder = createEmbedder({ ...embedderConfigFrom(config), keySource, onUsage: embeddingUsageRecorder(db) });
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
  publicUrl: env.PUBLIC_URL,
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
  publicUrl: env.PUBLIC_URL,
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

const chat = async (text: string, meta: { telegramMessageId?: number; channel?: TraceChannel; images?: ChatImage[] } = {}) => {
  const started = Date.now();
  const chatCfg = config.get("chat"); // read per turn: dashboard changes apply to the next message
  const reply = await respond(
    {
      db,
      client,
      chatModel: chatCfg.model,
      deferTools: chatCfg.deferTools === "on",
      dailyBudgetUsd: limits().dailyBudgetUsd,
      capture: async (url, o) => {
        const c = await capture(url, { note: o.note, trackId: o.trackId });
        return `${c.duplicate ? "Already saved" : "Saved"}: ${shortId(c.item.id)} ${c.item.type} "${c.item.title}"${c.item.estMin ? ` (${c.item.estMin}m)` : ""} → ${c.item.status}${c.trackTitle ? ` in ${c.trackTitle}` : ""}`;
      },
      recommend,
      requestApproval: (id, summary) => sendApprovalRequest(notifier, db, id, summary),
      semantic: semantic(),
      ops,
      calendar: calendarAccess,
      web: webData,
      apps: appsClient.access,
    },
    text,
    meta,
  );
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
      loginLink: () => createLoginLink(db, env.PUBLIC_URL),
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
  loginLink: () => createLoginLink(db, env.PUBLIC_URL),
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
      },
      new Date(),
    );
    await alerts.sync(["telegram", "whatsapp", "google", "budget"], found);
  } catch (err) {
    log.warn({ err: String(err) }, "problem check failed");
  }
};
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
};

config.onChange(async (section) => {
  if (section === "claude") {
    buildClaude();
    await buildEmbedder();
  }
  if (section === "embeddings") await buildEmbedder();
  if (section === "telegram") await telegram.apply();
  if (section === "whatsapp") await whatsapp.apply();
  void checkProblems();
  bus.emit("all");
});

/** Controls behind the dashboard's settings forms. */
const system: SystemControl = {
  status: () => ({
    claude: { label: providerOf(claudeClient).label, ready: !claudeError, error: claudeError, research: Boolean(researchSearch()) || Boolean(researchClient) || providerOf(claudeClient).webSearch },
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
  testClaude: () => testConnection(client),
};

/** What the agent's ops tools may do on the server (tools-ops.ts): same paths as the dashboard and buttons. */
const ops: OpsContext = {
  ritual: (kind) => ritual(kind),
  decideApproval: (id, d) => decide({ db, google, store, mcp: appsClient })(id, d),
  limits,
  setLimits: async (patch) => (await config.update("limits", patch), config.limits()),
  connections: () => connectorList({ db, env, store, google, config, system, keySource }, new Date()),
  loginLink: () => createLoginLink(db, env.PUBLIC_URL),
  chatModel: () => {
    const v = chatModelView(config);
    return { model: v.model, locked: v.modelLocked, applies: v.applies, provider: String(v.provider) };
  },
  setChatModel: async (model) => (await config.update("chat", { model }), config.get("chat").model),
};

const app = createHttpApp({
  db,
  env,
  store,
  google,
  log,
  chat: (text, images) => chat(text, { channel: "dashboard", ...(images?.length && { images }) }),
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
});
const server = serve({ fetch: app.fetch, port: env.PORT }, (info) => log.info(`http listening on :${info.port} (${env.PUBLIC_URL})`));

const boss = await startJobs(jobDeps);
await telegram.apply();
await whatsapp.apply(); // reconnects a linked device on every start
// Status-based problems (bot stopped, WhatsApp logged out, Google revoked, spend cap): every minute.
await checkProblems();
const problemTimer = setInterval(() => void checkProblems(), 60_000);

// First run: no Telegram chat to send /login from, so print a sign-in link (also: npm run login-link).
if (!config.get("telegram").chatId && config.get("whatsapp").enabled !== "on") {
  const link = await createLoginLink(db, env.PUBLIC_URL, new Date(), 60 * 60_000);
  log.warn(`Set up Steward in the dashboard (link valid for 1 hour, single use): ${link}`);
}

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  clearInterval(problemTimer);
  log.info({ signal }, "shutting down");
  await telegram.stop();
  await whatsapp.stop();
  await boss.stop({ graceful: true, timeout: 10_000 }).catch(() => {});
  server.close();
  await database.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
