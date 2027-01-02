/**
 * HTTP: health, dashboard auth (one-time link from Telegram → signed session cookie), the JSON API
 * the web app uses, connector flows (Google OAuth redirect), and the built web app.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import {
  type DB,
  RoutineError,
  addPatternToManual,
  archiveRoutine,
  decideRoutine,
  listRoutines,
  pictureOfYou,
  resolveMemoryId,
  restoreRoutine,
  updateRoutine,
  ENERGY_LEVELS,
  GOAL_HORIZONS,
  GOAL_STATUSES,
  NOTE_KINDS,
  TASK_CONTEXTS,
  TASK_KINDS,
  TASK_STATUSES,
  CATEGORY_IDS,
  MATTER_TYPES,
  addWatchItem,
  archiveWatchItem,
  heartbeatSettings,
  heartbeatsSince,
  listWatchItems,
  recentHeartbeats,
  addFeed,
  listFeeds,
  removeFeed,
  formatLocalShort,
  listApprovals,
  proposeApproval,
  proposeBlocksForPlan,
  computeWeekMetrics,
  getReview,
  listInsights,
  listReviews,
  nextWeekStart,
  respondInsight,
  saveWeeklyPlan,
  weekDays,
  weekStartOf,
  weeklyPlanFor,
  LEARNING_ITEM_STATUSES,
  LEARNING_ITEM_TYPES,
  RECALL_RATINGS,
  RETENTION_RANGE,
  dropRecallCard,
  dueRecallCards,
  getRecallCard,
  leechRecallCards,
  learningItems,
  missedCardContext,
  previewRecallIntervals,
  recallSettings,
  recallStatus,
  reviewRecallCard,
  rewriteRecallCard,
  splitRecallCard,
  suspendRecallCard,
  addLearningItem,
  createTrack,
  learningOverview,
  listLearningItems,
  listTracks,
  recentTakeaways,
  updateLearningItem,
  updateTrack,
  activitySummary,
  buildDayContext,
  createDevice,
  deviceStatus,
  listDevices,
  revokeDevice,
  setCategory,
  createGoal,
  createNote,
  createTask,
  freeOptions,
  getProfile,
  isValidTimezone,
  learnedRhythm,
  listGoals,
  listMatters,
  listTasks,
  loginTokens,
  parseUserDateTime,
  recentToolCalls,
  listChatSessions,
  recentMessages,
  sessionMessages,
  startChatSession,
  respondToMatter,
  searchNotes,
  spendSince,
  localToDate,
  localDate,
  updateGoal,
  updateNote,
  updateProfile,
  updateTask,
  usageByDay,
  AmbiguousIdError,
  MEMORY_KINDS,
  MemoryError,
  NotFoundError,
  currentMemories,
  decideMemory,
  editMemory,
  insights,
  notes,
  memoryArchive,
  savedByTasks,
  pendingMemories,
  remember,
  restoreMemory,
  retireMemory,
  reschedule,
  unpinBlock,
  appendMessage,
  TRACE_FEEDBACK,
  listTraces,
  setTraceFeedback,
  traceStatsByDay,
  tracesForMessages,
  traceStatsByModel,
  traceWeekComparison,
} from "@steward/core";
import { ReminderError, cancelReminder, reminderOverview } from "@steward/core";
import { chatModelView } from "./chat-model.ts";
import { deadlineRisks, getOutlook } from "@steward/core";
import { HabitError, WEEKDAY_CODES, addHabit, archiveHabit, listHabits, refreshTodayAfterHabitChange, updateHabit } from "@steward/core";
import { type LlmDeps, givesAnswerAway, startLearningSession, suggestRecallSplit } from "@steward/brain";
import { type ChatImage, FeatureUnavailableError, ImageError, type TurnProgress, stepLabel, transcriptionProvider } from "@steward/brain";
import { ChatTurns, TurnBusyError } from "./chat-turns.ts";
import { bodyLimit } from "hono/body-limit";
import { CHAT_BODY_LIMIT, readChatRequest } from "./integrations/images.ts";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "./events.ts";
import type { Logger } from "pino";
import { z } from "zod";
import { randomToken, sha256, sign, verify } from "./crypto.ts";
import type { Env } from "./env.ts";
import {
  type GoogleConfig,
  beginGoogleSignIn,
  completeGoogleAuth,
  googleTokenMatches,
  selectedGoogleClient,
  webRedirectUri,
  youtubeAccountReady,
  YOUTUBE_SCOPE,
  CALENDAR_WRITE_SCOPE,
  listGoogleCalendars,
  syncGoogleCalendar,
} from "./integrations/google.ts";
import { GoogleSignIns, PastedUrlError, RECONNECT_CLIENT_CHANGED, parsePastedCallback } from "./integrations/google-client.ts";
import { playlistIdFrom } from "./integrations/youtube-feed.ts";
import type { IntegrationStore } from "./integrations/store.ts";
import { ConfigError, type RuntimeConfig, SECTION_IDS, type Section } from "./config.ts";
import { WebDataError, isFirecrawlCloud } from "./integrations/webdata.ts";
import type { TelegramStatus } from "./telegram.ts";
import type { WhatsAppStatus } from "./whatsapp.ts";
import { createIngestApp } from "./ingest.ts";
import { createMcpApp } from "./mcp.ts";
import { helpText, isNewChat, newChatReply, parseHelp } from "./help.ts";
import { assertSafeUrl } from "./integrations/web.ts";
import type { Problem } from "./alerts.ts";
import { appEventsWebhook, appsApi } from "./apps-http.ts";
import type { AppsClient } from "./mcp-client.ts";
import { AgentTaskError, PeopleError, ScheduleError } from "@steward/core";
import { mountPeopleRoutes } from "./http-people.ts";
import { TasksUnavailableError, mountTaskRoutes } from "./tasks-http.ts";
import type { TaskEngine } from "./tasks/engine.ts";
import { mountSetupRoutes } from "./setup.ts";
import { type UpdateChecker, mountUpdateRoutes } from "./updates.ts";
import { type SemanticIndexer, describeVoice, mountAiModelRoutes } from "./ai-models.ts";
import type { KeySource } from "./integrations/key-source.ts";
import { ModelsError, type ModelsManager } from "./model-connections.ts";
import { modelsApi } from "./models-http.ts";
import { PublicUrl, type RequestLike, explicitAddress, requestOrigin } from "./public-url.ts";

/** Live state of the parts the dashboard can reconfigure. */
export interface SystemStatus {
  claude: { label: string; ready: boolean; error?: string; research: boolean; /** Provider id of the selection (catalog id). */ kind?: string };
  /** `label`: provider · model, e.g. "OpenAI · text-embedding-3-small". */
  embeddings: { model: string | null; label?: string; error?: string };
  telegram: TelegramStatus;
  whatsapp?: WhatsAppStatus;
}

/** Controls behind the dashboard's settings forms (wired in index.ts). */
export interface SystemControl {
  status(): SystemStatus;
  linkTelegram(): { code: string; url: string | null; expiresInMin: number };
  unlinkTelegram(): Promise<void>;
  /** Start a linking window (QR code, or a pairing code for this phone number). */
  linkWhatsApp?(phone?: string): Promise<void>;
  unlinkWhatsApp?(): Promise<void>;
  /** Throws if Telegram rejects the token. */
  validateTelegramToken(token: string): Promise<string>;
  /** A tiny real request to Claude. Returns a short description. */
  testClaude(): Promise<string>;
}

export interface HttpDeps {
  db: DB;
  env: Pick<Env, "APP_SECRET" | "PUBLIC_URL">;
  /** Dashboard-managed settings (absent in some tests: settings endpoints then return 503). */
  config?: RuntimeConfig;
  system?: SystemControl;
  store: IntegrationStore;
  google: GoogleConfig;
  log: Logger;
  /**
   * Talk to the agent from the dashboard. `images`: photos for this turn only (never stored). `live`:
   * progress for the page and the Stop button (chat-turns.ts runs it in the background).
   */
  chat?: (text: string, images?: ChatImage[], live?: { onProgress: (e: TurnProgress) => void; signal: AbortSignal }) => Promise<string>;
  ritual?: (kind: "morning" | "evening" | "weekly" | "digest") => Promise<string>;
  /** Save a link to the learning queue. */
  capture?: (url: string, note: string | null) => Promise<{ item: unknown; duplicate: boolean }>;
  /** Research suggestions for a track (isolated web-search pipeline). */
  recommend?: (trackId: string) => Promise<unknown[]>;
  /** Cheap model for learning session goals. Absent = deterministic plan. */
  llm?: () => LlmDeps | undefined;
  /** Gated actions: send an approval request, and decide one. */
  requestApproval?: (approvalId: string, summary: string) => Promise<void>;
  decideApproval?: (id: string, decision: "approve" | "decline") => Promise<unknown>;
  /** A wake signal from a device (may trigger the morning brief). */
  onWake?: () => Promise<unknown>;
  /** Change notifications for the dashboard's live updates. */
  bus?: EventBus;
  /** Directory of the built web app (apps/web/dist). */
  webDist?: string;
  /** Active failure alerts (dashboard banner). */
  alerts?: { active(): Problem[]; dismiss(key: string): boolean; resolve?(key: string): void };
  /** Semantic memory model id when embeddings are on (related note after a missed recall card; no model call). */
  semanticModel?: () => string | undefined;
  /** Connected apps (Steward as an MCP client): /api/mcp-connections and the /mcp-events webhook. */
  apps?: AppsClient;
  /** Update checks and the host's auto-update status (Settings → Updates). */
  updates?: UpdateChecker;
  /** Keys of model connections, reused by embeddings and voice when their own key is empty. */
  keySource?: KeySource;
  /** Semantic-memory indexing (progress and "re-index now" on the Connectors page). */
  semanticIndexer?: SemanticIndexer;
  /** Model connections, selection and decision model (/api/models). */
  models?: ModelsManager;
  /** Steward's public address (public-url.ts). Absent: built from config / PUBLIC_URL, memory only. */
  publicUrl?: PublicUrl;
  /** Background tasks and schedules (tasks/engine.ts): /api/tasks?status=open|finished, /api/schedules. */
  tasks?: TaskEngine;
  now?: () => Date;
}

const SESSION = "steward_session";
const SESSION_TTL = 30 * 86_400_000;
const LOGIN_TTL = 10 * 60_000;

/** Where the shared-client sign-in lands when the browser reaches Steward without the dashboard session. */
const PASTE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Finish Google sign-in</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.25rem;color:#18181b}code{background:#f4f4f5;padding:.1rem .3rem;border-radius:.25rem}</style></head>
<body><h1 style="font-size:1.25rem">Almost done</h1><p>Copy this page's whole address from the address bar, then paste it into Steward under <b>Connectors → Google Calendar → Paste the address</b>.</p>
<p style="color:#71717a;font-size:13px">This window isn't signed in to Steward, so it can't finish the sign-in by itself.</p></body></html>`;

/** Create a one-time login link (sent via Telegram /login, or printed by the login-link command). */
export async function createLoginLink(db: DB, publicUrl: string, now = new Date(), ttlMs = LOGIN_TTL): Promise<string> {
  const token = randomToken();
  await db.insert(loginTokens).values({ tokenHash: sha256(token), expiresAt: new Date(now.getTime() + ttlMs) });
  return `${publicUrl.replace(/\/$/, "")}/auth/callback?token=${token}`;
}

/**
 * Status of every connector, as shown on the Connectors page (and told by Steward when asked).
 * `request`: the dashboard request being answered, so the Google redirect URI shown is the one this
 * browser's sign-in will use; without it (chat tools, MCP), the background address.
 */
export async function connectorList(
  deps: Pick<HttpDeps, "db" | "env" | "store" | "google" | "config" | "system" | "keySource" | "publicUrl">,
  at: Date,
  opts: { request?: RequestLike } = {},
) {
  const explicitUrl = deps.publicUrl?.explicit() ?? null;
  const origin = opts.request ? (deps.publicUrl?.forRequest(opts.request) ?? requestOrigin(opts.request) ?? undefined) : undefined;
  const google = await deps.store.get("google");
  const gClient = selectedGoogleClient(deps.google);
  // Refresh tokens are bound to the client that issued them: after switching own ↔ shared, sign in again.
  const gMismatch = Boolean(gClient && google?.status === "connected" && google.credentials && !googleTokenMatches(deps.google, google));
  const ytScope = ((google?.meta.scopes as string[] | undefined) ?? []).includes(YOUTUBE_SCOPE);
  let playlistId: string | null = null;
  let playlistError: string | null = null;
  try {
    playlistId = deps.google.learnLaterPlaylist ? playlistIdFrom(deps.google.learnLaterPlaylist) : null;
  } catch (err) {
    playlistError = err instanceof Error ? err.message : String(err);
  }
  const ytAccount = youtubeAccountReady(deps.google, google);
  const sys = deps.system?.status();
  const tg = sys?.telegram;
  const claude = sys?.claude;
  const emb = sys?.embeddings;
  const naceSet = Boolean(deps.config?.get("nace").apiKey);
  const exaSet = Boolean(deps.config?.get("exa").apiKey);
  const fc = deps.config?.get("firecrawl");
  const firecrawlSet = Boolean(fc && (fc.apiKey || !isFirecrawlCloud(fc.baseUrl)));
  return [
    {
      id: "telegram",
      name: tg?.username ? `Telegram · @${tg.username}` : "Telegram",
      status: !tg || tg.state === "off" ? "needs_setup" : tg.state === "error" ? "needs_reconnect" : tg.chatLinked ? "connected" : "needs_setup",
      detail: !tg
        ? "Configured on the server"
        : tg.state === "off"
          ? "Add your bot token from @BotFather to talk to Steward from your phone."
          : tg.state === "error"
            ? `Not running: ${tg.error ?? "unknown error"}`
            : tg.chatLinked
              ? "Linked to your private chat. Only that chat can talk to Steward."
              : "Bot is running. Link your chat so Steward knows it's you.",
      meta: tg ? { chatLinked: tg.chatLinked, chatLockedByEnv: tg.chatLockedByEnv, botState: tg.state } : undefined,
    },
    {
      id: "claude",
      name: "AI model · " + (claude?.label ?? "Claude API"),
      status: !claude ? "connected" : claude.ready ? "connected" : "needs_setup",
      detail: !claude
        ? "Configured on the server"
        : !claude.ready
          ? (claude.error ?? "Connect an AI model under Models.")
          : (claude.kind ?? (claude.label.startsWith("Amazon Bedrock") ? "bedrock" : claude.label.startsWith("Claude API") ? "anthropic" : "other")) === "bedrock"
            ? `Runs on your AWS account through Amazon Bedrock.${claude.research ? "" : " Learning recommendations need web search: connect Exa or Firecrawl below."}`
            : (claude.kind ?? (claude.label.startsWith("Claude API") ? "anthropic" : "other")) === "anthropic"
              ? "Ready."
              : `Runs through the Vercel AI SDK.${claude.research ? "" : " Learning recommendations need web search: connect Exa or Firecrawl below."}`,
    },
    {
      id: "google",
      name: "Google Calendar",
      status: !gClient ? "unavailable" : gMismatch ? "needs_reconnect" : (google?.status ?? "disconnected"),
      detail: !gClient
        ? "Add your Google OAuth client below to connect your calendar."
        : gMismatch
          ? RECONNECT_CLIENT_CHANGED
          : google?.meta.email
            ? `Signed in as ${String(google.meta.email)}`
            : "Sign in with Google for read-only access to your calendar.",
      meta: {
        ...(google && {
          calendars: google.meta.calendars ?? ["primary"],
          lastSyncAt: google.lastSyncAt,
          lastError: gMismatch ? null : (google.meta.lastError ?? null),
          timeBlocking: ((google.meta.scopes as string[] | undefined) ?? []).includes(CALENDAR_WRITE_SCOPE),
        }),
        clientKind: gClient?.kind ?? null,
        sharedAvailable: Boolean(deps.google.shared),
        ownLockedByEnv: Boolean(deps.config && (deps.config.isEnvLocked("google", "clientId") || deps.config.isEnvLocked("google", "clientSecret"))),
        redirectUri: webRedirectUri(deps.google, origin),
        /** Set when an explicit address (PUBLIC_URL or Settings → General) decides the redirect, not the browser's address. */
        publicUrl: explicitUrl ? { url: explicitUrl.url, source: explicitUrl.source } : null,
      },
    },
    {
      id: "memory",
      name: "Semantic memory",
      status: emb?.error ? "needs_setup" : emb?.model ? "connected" : "disconnected",
      detail: emb?.error
        ? emb.error
        : emb?.model
          ? `Finds related ideas by meaning (${emb.label ?? emb.model}${emb.model.startsWith("bedrock") ? ", in your AWS account" : ""}). Vectors are stored in your own database.`
          : "Off: recall uses keywords only. Pick an embedding model below: Voyage, OpenAI, Gemini, Mistral, Cohere, Jina, Bedrock, Fireworks, or Ollama on your own computer.",
    },
    ...(sys?.whatsapp
      ? [
          {
            id: "whatsapp",
            name: sys.whatsapp.linkedNumber ? `WhatsApp · +${sys.whatsapp.linkedNumber}` : "WhatsApp",
            status:
              sys.whatsapp.state === "open"
                ? "connected"
                : sys.whatsapp.state === "off"
                  ? "disconnected"
                  : sys.whatsapp.state === "error"
                    ? "needs_reconnect"
                    : sys.whatsapp.state === "connecting"
                      ? "needs_reconnect"
                      : "needs_setup",
            detail:
              sys.whatsapp.state === "open"
                ? `Message this number from +${sys.whatsapp.ownerNumber ?? "your number"}; Steward ignores everyone else.`
                : sys.whatsapp.state === "off"
                  ? "Talk to Steward on WhatsApp through a spare number linked as a device. Unofficial: the spare number could be banned."
                  : sys.whatsapp.state === "connecting"
                    ? "Reconnecting to WhatsApp…"
                    : (sys.whatsapp.error ?? "Link the spare number to finish setup."),
            meta: { whatsapp: sys.whatsapp },
          },
        ]
      : []),
    ...(deps.config
      ? [
          await (async () => {
            const v = await describeVoice({ config: deps.config!, keySource: deps.keySource });
            const name = v.provider === "off" ? "" : v.provider === "openai-compatible" ? "your own server" : (transcriptionProvider(v.provider)?.label ?? v.provider);
            const via = v.keyFrom === "connection" ? `, using your ${name} connection's key` : "";
            return {
              id: "voice",
              name: "Voice notes",
              status: v.provider === "off" ? "disconnected" : v.ready ? "connected" : "needs_setup",
              detail:
                v.provider === "off"
                  ? "Send voice notes on Telegram or WhatsApp; Steward transcribes them and answers. Choose OpenAI, Groq, Deepgram, ElevenLabs, Mistral, Gemini, AssemblyAI or a local server."
                  : !v.ready
                    ? (v.error ?? `Finish setting up ${name}.`)
                    : `Transcribed by ${name}${v.modelId ? ` (${v.modelId})` : ""}${via}${v.provider === "openai-compatible" ? ", audio stays on your machines" : ""}. The audio is discarded after transcription.`,
            };
          })(),
        ]
      : []),
    {
      id: "exa",
      name: "Exa (web search)",
      status: exaSet ? "connected" : "disconnected",
      detail: "Optional. Lets chat search the web (\"look up…\") and finds learning recommendations, with any AI provider. Results are treated as untrusted text; each search counts toward the daily cap.",
    },
    {
      id: "firecrawl",
      name: fc && !isFirecrawlCloud(fc.baseUrl) ? "Firecrawl (reading links, self-hosted)" : "Firecrawl (reading links)",
      status: firecrawlSet ? "connected" : "disconnected",
      detail: "Optional. Lets chat read a page you share (\"summarise this link\"), and searches for learning recommendations when Exa isn't connected. Public pages only; the text is treated as untrusted.",
    },
    {
      id: "nace",
      name: "Nace (fast decisions)",
      status: naceSet ? "connected" : "disconnected",
      detail: "Optional. Cheap calibrated yes/no checks before background work. Only anonymous features are sent.",
    },
    ...(await (async () => {
      const devs = await listDevices(deps.db);
      const entry = (kind: "mac" | "ios", id: string, name: string, detail: string) => {
        const mine = devs.filter((d) => d.kind === kind);
        const statuses = mine.map((d) => deviceStatus(d, at));
        return {
          id,
          name,
          status: mine.length === 0 ? "disconnected" : statuses.every((s) => s === "ok") ? "connected" : statuses.includes("never") ? "needs_setup" : "needs_reconnect",
          detail: mine.length ? `${mine.length} device${mine.length > 1 ? "s" : ""}: ${mine.map((d) => d.name).join(", ")}` : detail,
        };
      };
      const mcpClients = devs.filter((d) => d.kind === "mcp");
      return [
        {
          id: "mcp",
          name: "Claude Code & Claude Desktop (MCP)",
          status: mcpClients.length ? "connected" : "disconnected",
          detail: mcpClients.length
            ? `${mcpClients.length} client${mcpClients.length > 1 ? "s" : ""}: ${mcpClients.map((d) => `${d.name} (${d.scope === "read" ? "read-only" : "read & write"})`).join(", ")}`
            : "Ask Claude about your tasks, plan, learning and notes from your editor or desktop.",
        },
        entry("mac", "mac", "Mac activity (ActivityWatch + Screen Time)", "Apps, sites and iPhone Screen Time, summarised on your Mac. No titles or URLs leave it."),
        entry("ios", "iphone", "iPhone Shortcuts", "Wake-up, Focus changes and distracting-app opens, in real time."),
      ];
    })()),
    {
      id: "youtube",
      name: "YouTube Learn Later",
      status: playlistId || ytAccount
        ? "connected"
        : playlistError
          ? "needs_setup"
          : gMismatch || (gClient && google?.status === "connected" && !ytScope) || (gClient && google?.status === "needs_reconnect")
            ? "needs_reconnect"
            : "disconnected",
      detail: playlistId
        ? `Following your playlist link. New videos land in your learning backlog${ytAccount ? " with their length" : "; lengths are estimated (sign in with Google for exact ones)"}.`
        : playlistError
          ? `Playlist link: ${playlistError}`
          : ytAccount
            ? 'Watching the playlist named "Learn Later" in your YouTube account. New videos land in your learning backlog with their length.'
            : gMismatch || (gClient && google?.status === "needs_reconnect")
              ? "Sign in with Google again, or paste a public or unlisted playlist link instead."
              : gClient && google?.status === "connected"
                ? "Reconnect Google to grant read-only YouTube access, or paste a public or unlisted playlist link instead."
                : gClient
                  ? 'Sign in with Google and make a playlist named "Learn Later", or paste a public or unlisted playlist link (no sign-in). New videos land in your learning backlog.'
                  : "Paste the link of a public or unlisted YouTube playlist (no sign-in needed). New videos land in your learning backlog.",
      meta: { googleSignIn: Boolean(gClient), googleConnected: google?.status === "connected" && !gMismatch, clientKind: gClient?.kind ?? null, playlistId },
    },
  ];
}

export function createHttpApp(deps: HttpDeps) {
  const app = new Hono();
  const now = deps.now ?? (() => new Date());
  const publicUrl = deps.publicUrl ?? new PublicUrl({ explicit: explicitAddress(deps.config, deps.env.PUBLIC_URL), fallback: deps.env.PUBLIC_URL });
  const listDeps = { ...deps, publicUrl };
  const secret = deps.env.APP_SECRET;
  const limits = () => deps.config?.limits() ?? { dailyBudgetUsd: 2, proactiveBudgetUsd: 0.5 };
  const googleSignIns = new GoogleSignIns();
  const LOGIN_HINT = "Send /login to your Steward bot, or run `steward login-link` (installer) or `npm run login-link` (source) on the server, for a sign-in link.";

  const authed = (c: Context) => {
    const v = getCookie(c, SESSION);
    return Boolean(v && verify(secret, v, now().getTime()) === "owner");
  };
  const requireAuth: MiddlewareHandler = async (c, next) => {
    if (!authed(c)) return c.json({ error: "unauthorized", hint: LOGIN_HINT }, 401);
    // Only the owner's own requests teach Steward its address (never unauthenticated ones: Host poisoning).
    void publicUrl.observe(c);
    await next();
  };
  /** Where a Google sign-in started from this (owner) request goes back to: own client → `origin`, shared client → direct when `requestHost` is localhost. */
  const signInPlace = (c: Context) => {
    const seen = requestOrigin(c);
    return { origin: publicUrl.forRequest(c), requestHost: seen ? new URL(seen).host : c.req.header("host") };
  };
  const body = async <S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> => {
    const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return parsed.data;
  };

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status as 400);
    if (err instanceof ModelsError) return c.json({ error: err.message, ...err.extra }, err.status);
    if (err instanceof MemoryError || err instanceof AmbiguousIdError || err instanceof HabitError || err instanceof ImageError || err instanceof RoutineError || err instanceof PeopleError || err instanceof ScheduleError || err instanceof AgentTaskError) return c.json({ error: err.message }, 400);
    if (err instanceof TasksUnavailableError) return c.json({ error: err.message }, 503);
    if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
    // Something the user can fix in Connectors (e.g. recommendations without a web search connected).
    if (err instanceof FeatureUnavailableError || err instanceof WebDataError) return c.json({ error: err.message }, 409);
    deps.log.error({ err }, "http error");
    return c.json({ error: err.message || "internal error" }, 500);
  });

  app.get("/health", async (c) => {
    try {
      await deps.db.execute(sql`select 1`);
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false, error: "database unreachable" }, 503);
    }
  });

  // ---------- Auth ----------
  app.get("/auth/callback", async (c) => {
    const token = c.req.query("token") ?? "";
    const at = now();
    const used = await deps.db
      .update(loginTokens)
      .set({ usedAt: at })
      .where(and(eq(loginTokens.tokenHash, sha256(token)), isNull(loginTokens.usedAt), gt(loginTokens.expiresAt, at)))
      .returning({ h: loginTokens.tokenHash });
    if (used.length === 0) return c.text(`This sign-in link is invalid or expired. ${LOGIN_HINT}`, 401);
    setCookie(c, SESSION, sign(secret, "owner", SESSION_TTL, at.getTime()), {
      httpOnly: true,
      sameSite: "Lax",
      secure: publicUrl.secure(c),
      path: "/",
      maxAge: SESSION_TTL / 1000,
    });
    // Only same-site relative paths (no "//host" open redirects).
    const next = c.req.query("next") ?? "/";
    return c.redirect(/^\/(?!\/)[\w\-/?=&.%]*$/.test(next) ? next : "/");
  });
  app.post("/auth/logout", (c) => {
    deleteCookie(c, SESSION, { path: "/" });
    return c.json({ ok: true });
  });
  app.get("/api/session", (c) => c.json({ authenticated: authed(c) }));

  // ---------- API (authenticated) ----------
  const api = new Hono();
  api.use("*", requireAuth);
  // Any successful change through the API → tell other open dashboards (and Telegram-driven views) to refresh.
  api.use("*", async (c, next) => {
    await next();
    if (c.req.method !== "GET" && c.res.status < 400) deps.bus?.emit("all");
  });

  // Chat sessions ("New chat"): only the current one is replayed to the model; past ones stay readable.
  api.get("/chat/sessions", async (c) => c.json(await listChatSessions(deps.db)));
  api.post("/chat/sessions", async (c) => c.json(await startChatSession(deps.db, now(), "dashboard")));
  api.get("/messages", async (c) => {
    const s = c.req.query("session");
    const session = s === undefined || s === "current" ? null : Number(s);
    if (session !== null && !Number.isInteger(session)) throw new HttpError(400, "bad session");
    const rows = await sessionMessages(deps.db, session, Math.min(Number(c.req.query("limit")) || 60, 200));
    // Agent replies carry their trace, so the chat can show 👍/👎.
    const traced = await tracesForMessages(deps.db, rows.filter((r) => r.role === "assistant").map((r) => r.id));
    return c.json(
      rows.map(({ id, role, content, source, createdAt }) => {
        const t = traced.get(id);
        // The turn's steps as labels + durations (never tool arguments or output), shown folded under the reply.
        const steps = t?.tools.map((x) => ({ label: stepLabel(x.name), ok: x.ok, ...(x.ms !== undefined && { ms: x.ms }) }));
        return { id, role, content, source, createdAt, ...(t && { traceId: t.id, feedback: t.feedback, feedbackNote: t.feedbackNote, steps }) };
      }),
    );
  });

  // ---------- Traces, feedback, alerts ----------
  api.get("/traces", async (c) => c.json(await listTraces(deps.db, Math.min(Number(c.req.query("limit")) || 50, 500))));
  api.get("/traces/stats", async (c) => {
    const days = Math.min(Number(c.req.query("days")) || 14, 90);
    const tz = (await getProfile(deps.db)).timezone;
    const since = localToDate(localDate(new Date(now().getTime() - (days - 1) * 86_400_000), tz), "00:00", tz);
    return c.json({
      rows: await traceStatsByDay(deps.db, since, tz),
      byModel: await traceStatsByModel(deps.db, since, tz),
      compare: await traceWeekComparison(deps.db, now()),
    });
  });
  api.post("/traces/:id/feedback", async (c) => {
    const b = await body(c, z.object({ feedback: z.enum(TRACE_FEEDBACK).nullable(), note: z.string().max(1000).nullish() }));
    const t = await setTraceFeedback(deps.db, c.req.param("id"), b, now());
    return c.json({ id: t.id, feedback: t.feedback, feedbackNote: t.feedbackNote });
  });
  api.get("/alerts", (c) => c.json(deps.alerts?.active() ?? []));
  api.post("/alerts/:key/dismiss", (c) => {
    if (!deps.alerts?.dismiss(c.req.param("key"))) throw new HttpError(404, "no such alert");
    return c.json({ ok: true });
  });

  /**
   * Server-sent events: topics that changed (`change`; the UI refetches what it shows) and live chat
   * turn progress (`turn`). Proxy-safe: `X-Accel-Buffering: no` stops nginx buffering the stream,
   * `no-transform` keeps proxies/CDNs from compressing or holding it, and a first comment plus a ping
   * every 15 s get bytes moving at once and keep idle-timeout proxies (Cloudflare: 100 s) open.
   */
  api.get("/events", (c) => {
    const res = streamSSE(c, async (stream) => {
      let pending = new Set<string>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const flush = () => {
        const topics = [...pending];
        pending = new Set();
        timer = undefined;
        void stream.writeSSE({ event: "change", data: JSON.stringify({ topics }) });
      };
      const unsubscribe = deps.bus?.subscribe((t) => {
        pending.add(t);
        timer ??= setTimeout(flush, 300); // coalesce bursts
      });
      // Named live events with data (background task progress: `task`), sent as they happen.
      const unsubscribeEvents = deps.bus?.subscribeEvents((event, data) => void stream.writeSSE({ event, data: JSON.stringify(data) }));
      // Turn events go out as they come (chat-turns.ts already batches text deltas).
      const unsubscribeTurns = deps.bus?.subscribeTurns((e) => void stream.writeSSE({ event: "turn", data: JSON.stringify(e) }));
      await stream.write(": connected\n\n");
      await stream.writeSSE({ event: "ready", data: "{}", retry: 3000 });
      const heartbeat = setInterval(() => void stream.writeSSE({ event: "ping", data: "{}" }), 15_000);
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      clearInterval(heartbeat);
      if (timer) clearTimeout(timer);
      unsubscribe?.();
      unsubscribeEvents?.();
      unsubscribeTurns?.();
    });
    res.headers.set("Cache-Control", "no-cache, no-transform");
    res.headers.set("X-Accel-Buffering", "no");
    return res;
  });

  api.get("/overview", async (c) => {
    const ctx = await buildDayContext(deps.db, now());
    const tz = ctx.tz;
    const dayStart = localToDate(ctx.day, "00:00", tz);
    return c.json({
      profile: {
        timezone: tz,
        settings: ctx.profile.settings,
        onboarded: Boolean(ctx.profile.onboardedAt),
      },
      day: {
        date: ctx.day,
        minuteNow: ctx.minuteNow,
        mode: ctx.mode,
        events: ctx.events,
        gaps: ctx.gaps,
        plan: ctx.plan,
        completedToday: ctx.completedToday,
        dueNow: ctx.dueNow,
        waitingOn: ctx.waitingOn,
        neglectedGoals: ctx.neglectedGoals,
        ranked: ctx.ranked.slice(0, 10),
        activity: ctx.activity,
      },
      free: freeOptions(ctx, 30, "medium"),
      spend: {
        today: await spendSince(deps.db, dayStart),
        budget: limits().dailyBudgetUsd,
      },
    });
  });

  const taskBody = z.object({
    title: z.string().min(1).optional(),
    notes: z.string().nullable().optional(),
    kind: z.enum(TASK_KINDS).optional(),
    status: z.enum(TASK_STATUSES).optional(),
    due: z.string().nullable().optional(),
    scheduledFor: z.string().nullable().optional(),
    estMin: z.number().int().positive().nullable().optional(),
    energy: z.enum(ENERGY_LEVELS).nullable().optional(),
    context: z.enum(TASK_CONTEXTS).nullable().optional(),
    person: z.string().nullable().optional(),
    goalId: z.string().nullable().optional(),
    priority: z.number().int().min(-1).max(2).optional(),
    recurrence: z.string().nullable().optional(),
  });
  const toTaskInput = async (b: z.infer<typeof taskBody>) => {
    const { due, ...rest } = b;
    const tz = (await getProfile(deps.db)).timezone;
    return { ...rest, ...(due !== undefined && { dueAt: due ? parseUserDateTime(due, tz) : null }) };
  };

  // Background tasks and schedules: tasks-http.ts (mounted first: GET /tasks?status=open|finished is theirs).
  mountTaskRoutes(api, { db: deps.db, engine: deps.tasks, now, body, alerts: deps.alerts });
  api.get("/tasks", async (c) => {
    const status = c.req.query("status");
    const statuses = status === "done" ? (["done"] as const) : status === "all" ? [...TASK_STATUSES] : undefined;
    const kind = c.req.query("kind");
    return c.json(
      await listTasks(deps.db, {
        statuses: statuses ? [...statuses] : undefined,
        kinds: kind && (TASK_KINDS as readonly string[]).includes(kind) ? [kind as (typeof TASK_KINDS)[number]] : undefined,
        search: c.req.query("q") || undefined,
        limit: 200,
      }),
    );
  });
  api.post("/tasks", async (c) => {
    const b = await body(c, taskBody.extend({ title: z.string().min(1) }));
    return c.json(await createTask(deps.db, { ...(await toTaskInput(b)), title: b.title, source: "dashboard" }, now()), 201);
  });
  api.patch("/tasks/:id", async (c) => {
    const b = await body(c, taskBody);
    return c.json(await updateTask(deps.db, c.req.param("id"), await toTaskInput(b), now()));
  });

  /** Reminders (Tasks page): upcoming, and the last week's fired / missed / cancelled ones. */
  api.get("/reminders", async (c) => c.json(await reminderOverview(deps.db, now())));
  api.post("/reminders/:id/cancel", async (c) => {
    try {
      return c.json(await cancelReminder(deps.db, c.req.param("id")));
    } catch (err) {
      if (err instanceof ReminderError) throw new HttpError(409, err.message);
      throw err;
    }
  });

  const goalBody = z.object({
    title: z.string().min(1).optional(),
    why: z.string().nullable().optional(),
    area: z.string().nullable().optional(),
    horizon: z.enum(GOAL_HORIZONS).optional(),
    status: z.enum(GOAL_STATUSES).optional(),
    weeklyTargetMin: z.number().int().min(0).nullable().optional(),
    targetDate: z.string().nullable().optional(),
  });
  api.get("/goals", async (c) =>
    c.json(await listGoals(deps.db, c.req.query("all") ? [...GOAL_STATUSES] : ["active"])),
  );
  api.post("/goals", async (c) => {
    const b = await body(c, goalBody.extend({ title: z.string().min(1) }));
    return c.json(await createGoal(deps.db, { ...b, title: b.title }), 201);
  });
  api.patch("/goals/:id", async (c) => c.json(await updateGoal(deps.db, c.req.param("id"), await body(c, goalBody))));

  // Habits (Goals page): soft recurring blocks; a change rebuilds today's timetable if there is one.
  const habitBody = z.object({
    title: z.string().min(1).max(200).optional(),
    days: z.string().optional(),
    idealTime: z.string().nullable().optional(),
    windowStart: z.string().nullable().optional(),
    windowEnd: z.string().nullable().optional(),
    minMin: z.number().int().optional(),
    maxMin: z.number().int().optional(),
    energy: z.enum(ENERGY_LEVELS).optional(),
    active: z.boolean().optional(),
  });
  api.get("/habits", async (c) => c.json(await listHabits(deps.db, { includeArchived: Boolean(c.req.query("all")) })));
  api.post("/habits", async (c) => {
    const b = await body(c, habitBody.extend({ title: z.string().min(1).max(200) }));
    const h = await addHabit(deps.db, b, now());
    await refreshTodayAfterHabitChange(deps.db, now(), `habit added: "${h.title}"`);
    return c.json(h, 201);
  });
  api.patch("/habits/:id", async (c) => {
    const h = await updateHabit(deps.db, c.req.param("id"), await body(c, habitBody), now());
    await refreshTodayAfterHabitChange(deps.db, now(), `habit changed: "${h.title}"`);
    return c.json(h);
  });
  api.post("/habits/:id/archive", async (c) => {
    const h = await archiveHabit(deps.db, c.req.param("id"), now());
    await refreshTodayAfterHabitChange(deps.db, now(), `habit archived: "${h.title}"`);
    return c.json(h);
  });

  const noteBody = z.object({
    kind: z.enum(NOTE_KINDS).optional(),
    title: z.string().min(1).optional(),
    body: z.string().optional(),
    rationale: z.string().nullable().optional(),
    tags: z.array(z.string()).optional(),
    goalId: z.string().nullable().optional(),
    archived: z.boolean().optional(),
  });
  api.get("/notes", async (c) => {
    const kind = c.req.query("kind");
    const rows = await searchNotes(deps.db, c.req.query("q") ?? "", {
      kinds: kind && (NOTE_KINDS as readonly string[]).includes(kind) ? [kind as (typeof NOTE_KINDS)[number]] : undefined,
      tag: c.req.query("tag") || undefined,
      limit: 100,
    });
    return c.json(rows.map((r) => r.note));
  });
  api.post("/notes", async (c) => {
    const b = await body(c, noteBody.extend({ title: z.string().min(1) }));
    return c.json(await createNote(deps.db, { ...b, title: b.title, source: "dashboard" }, now()), 201);
  });
  api.patch("/notes/:id", async (c) => c.json(await updateNote(deps.db, c.req.param("id"), await body(c, noteBody))));

  api.get("/matters", async (c) => c.json(await listMatters(deps.db, 60)));
  api.post("/matters/:id/respond", async (c) => {
    const { action, minutes } = await body(
      c,
      z.object({ action: z.enum(["done", "dismiss", "useful", "not_useful", "snooze"]), minutes: z.number().int().min(15).max(10080).optional() }),
    );
    return c.json(
      await respondToMatter(deps.db, c.req.param("id"), action === "snooze" ? { snoozeMinutes: minutes ?? 180 } : action, now()),
    );
  });

  // Reflective heartbeat: recent beats (outcome, time, cost) and the watch list.
  api.get("/heartbeats", async (c) => {
    const p = await getProfile(deps.db);
    const dayStart = localToDate(localDate(now(), p.timezone), "00:00", p.timezone);
    return c.json({ ...heartbeatSettings(p.settings), today: await heartbeatsSince(deps.db, dayStart), beats: await recentHeartbeats(deps.db, 20) });
  });
  api.get("/watch", async (c) => c.json(await listWatchItems(deps.db, { includeArchived: Boolean(c.req.query("all")) })));
  api.post("/watch", async (c) => {
    const { text } = await body(c, z.object({ text: z.string().min(3).max(300) }));
    const item = await addWatchItem(deps.db, { text, source: "dashboard" }, now()).catch((err: Error) => {
      throw new HttpError(400, err.message);
    });
    return c.json(item, 201);
  });
  api.post("/watch/:id/archive", async (c) => c.json(await archiveWatchItem(deps.db, c.req.param("id"), now())));

  // People (light CRM) and upcoming meeting briefs: http-people.ts.
  mountPeopleRoutes(api, { db: deps.db, now, body });
  // Embedding and transcription model catalogs, current choice and indexing progress: ai-models.ts.
  mountAiModelRoutes(api, { db: deps.db, config: deps.config, keySource: deps.keySource, indexer: deps.semanticIndexer });

  api.get("/usage", async (c) => {
    const days = Math.min(Number(c.req.query("days")) || 14, 90);
    const tz = (await getProfile(deps.db)).timezone;
    const since = localToDate(localDate(new Date(now().getTime() - (days - 1) * 86_400_000), tz), "00:00", tz);
    return c.json({
      rows: await usageByDay(deps.db, since, tz),
      budget: { daily: limits().dailyBudgetUsd, proactive: limits().proactiveBudgetUsd },
    });
  });
  api.get("/audit", async (c) => c.json(await recentToolCalls(deps.db, Math.min(Number(c.req.query("limit")) || 100, 500))));

  // Settings plus the rhythm the timetable uses (lunch, end of work) and what was learned, for hints.
  const settingsJson = async (p: Awaited<ReturnType<typeof getProfile>>) => {
    const r = await learnedRhythm(deps.db, p, now());
    return {
      timezone: p.timezone,
      settings: p.settings,
      manualMd: p.manualMd,
      onboarded: Boolean(p.onboardedAt),
      rhythm: { lunch: { start: r.lunch.start, minutes: r.lunch.minutes, source: r.lunch.source }, workEnd: r.workEnd, learned: r.learned },
    };
  };
  api.get("/settings", async (c) => c.json(await settingsJson(await getProfile(deps.db))));
  api.patch("/settings", async (c) => {
    const hhmm = z.string().regex(/^\d{2}:\d{2}$/);
    const b = await body(
      c,
      z.object({
        timezone: z.string().refine(isValidTimezone, "unknown timezone").optional(),
        manualMd: z.string().max(12_000).optional(),
        settings: z
          .object({
            displayName: z.string().trim().max(60),
            wakeTime: hhmm,
            sleepTime: hhmm,
            morningBriefTime: hhmm,
            eveningCheckoutTime: hhmm,
            quietHours: z.object({ start: hhmm, end: hhmm }),
            nudgeBudget: z.number().int().min(0).max(10),
            weekStartsOn: z.union([z.literal(0), z.literal(1)]),
            weeklyReviewDay: z.number().int().min(0).max(6),
            weeklyReviewTime: hhmm,
            digestDay: z.number().int().min(0).max(6),
            digestTime: hhmm,
            mutedNudgeTypes: z.array(z.enum(MATTER_TYPES)),
            // Rhythm overrides: null clears one and lets Steward learn it again.
            lunchStart: hhmm.nullable(),
            lunchMinutes: z.number().int().min(10).max(180).nullable(),
            workEndTime: hhmm.nullable(),
            // Spaced recall: reviews per day and the recall probability FSRS aims for.
            recallDailyCap: z.number().int().min(1).max(100),
            recallRetention: z.number().min(RETENTION_RANGE.min).max(RETENTION_RANGE.max),
            // Reflective heartbeat: on/off and beats per day (≤ 6).
            reflectiveCheckins: z.boolean(),
            maxBeatsPerDay: z.number().int().min(1).max(6),
            // Per-weekday working hours (null = a day off from work; a missing day = learned) and the post-meeting buffer.
            workHours: z
              .partialRecord(
                z.enum(WEEKDAY_CODES),
                z
                  .object({ start: hhmm, end: hhmm })
                  .refine((h) => h.end > h.start, "working hours must end after they start")
                  .nullable(),
              )
              .nullable(),
            postMeetingBufferMin: z.number().int().min(0).max(60),
            // Meeting prep: minutes before a meeting with other people (0 = off), and the optional company web lookup.
            meetingPrepMinutes: z.number().int().min(0).max(240),
            meetingPrepWeb: z.boolean(),
          })
          .partial()
          .optional(),
      }),
    );
    const p = await updateProfile(deps.db, b);
    return c.json(await settingsJson(p));
  });

  const chatBodyLimit = bodyLimit({ maxSize: CHAT_BODY_LIMIT, onError: (c) => c.json({ error: "That message is too large. Attach up to 4 images of 5 MB each." }, 413) });
  // Dashboard turns run in the background (chat-turns.ts): the request returns at once, so a proxy's
  // read timeout can't strand the page. Progress: SSE `event: turn`, or poll GET /chat/turns/:id.
  const turns = deps.chat
    ? new ChatTurns({
        run: (text, images, live) => deps.chat!(text, images, live),
        emit: (e) => deps.bus?.emitTurn(e),
        now: () => now().getTime(),
        onError: (err) => deps.log.error({ err }, "chat turn failed"),
      })
    : undefined;
  const startTurn = (c: Context, text: string, images?: ChatImage[]) => {
    try {
      const turn = turns!.start(text, images);
      return c.json({ turnId: turn.id, turn }, 202);
    } catch (err) {
      if (err instanceof TurnBusyError) return c.json({ error: err.message, turnId: err.turnId }, 409);
      throw err;
    }
  };
  api.post("/chat", chatBodyLimit, async (c) => {
    if (!deps.chat || !turns) throw new HttpError(503, "chat is not available");
    // JSON { text, images? } or multipart (integrations/images.ts); images are validated, never stored.
    const { text, images } = await readChatRequest(c);
    if (images.length) return startTurn(c, text, images);
    // /new starts a fresh chat session without the model.
    if (isNewChat(text)) {
      const r = await startChatSession(deps.db, now(), "dashboard");
      return c.json({ reply: newChatReply(r.started), newSession: r.started });
    }
    // /help is answered without the model, and kept in the conversation like any other turn.
    const topic = parseHelp(text);
    if (topic !== null) {
      const reply = helpText("dashboard", topic || undefined);
      await appendMessage(deps.db, "user", text, undefined, now());
      await appendMessage(deps.db, "assistant", reply, undefined, now());
      return c.json({ reply });
    }
    return startTurn(c, text);
  });
  // The running turn, so a reloaded page picks it back up ({ turn: null } when idle).
  api.get("/chat/turns/current", (c) => c.json({ turn: turns?.current() ?? null }));
  api.get("/chat/turns/:id", (c) => {
    const turn = turns?.get(c.req.param("id"));
    if (!turn) throw new HttpError(404, "That turn has finished and is no longer tracked. Its reply is in the conversation.");
    return c.json(turn);
  });
  api.post("/chat/turns/:id/stop", (c) => {
    if (!turns?.get(c.req.param("id"))) throw new HttpError(404, "no such turn");
    return c.json({ stopped: turns.stop(c.req.param("id")) });
  });
  api.post("/rituals/:kind/run", async (c) => {
    const kind = c.req.param("kind");
    if (!deps.ritual || !["morning", "evening", "weekly", "digest"].includes(kind)) throw new HttpError(400, "unknown ritual");
    return c.json({ result: await deps.ritual(kind as "morning" | "evening" | "weekly" | "digest") });
  });

  // ---------- Devices & time ----------
  api.get("/devices", async (c) => {
    const at = now();
    return c.json((await listDevices(deps.db)).map(({ tokenHash: _h, ...d }) => ({ ...d, status: deviceStatus(d, at) })));
  });
  api.post("/devices", async (c) => {
    const { name, kind, scope } = await body(
      c,
      z.object({ name: z.string().min(1).max(60), kind: z.enum(["mac", "ios", "mcp"]), scope: z.enum(["read", "full"]).default("full") }),
    );
    const { device, token } = await createDevice(deps.db, name, kind, kind === "mcp" ? scope : "full");
    const base = publicUrl.forRequest(c);
    return c.json(
      {
        id: device.id,
        name: device.name,
        kind: device.kind,
        token, // shown once
        scope: device.scope,
        endpoints: { activity: `${base}/ingest/activity`, event: `${base}/ingest/event`, mcp: `${base}/mcp` },
      },
      201,
    );
  });
  api.delete("/devices/:id", async (c) => {
    await revokeDevice(deps.db, c.req.param("id"), now());
    return c.json({ ok: true });
  });

  api.get("/time", async (c) => {
    const p = await getProfile(deps.db);
    const day = c.req.query("date") ?? localDate(now(), p.timezone);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, "date must be YYYY-MM-DD");
    return c.json(await activitySummary(deps.db, { day, tz: p.timezone, now: now(), wake: p.settings.wakeTime, sleep: p.settings.sleepTime }));
  });
  api.post("/time/category", async (c) => {
    const b = await body(
      c,
      z.object({ field: z.enum(["app", "domain"]), value: z.string().min(1).max(200), category: z.enum(CATEGORY_IDS as [string, ...string[]]) }),
    );
    const updated = await setCategory(deps.db, { field: b.field, value: b.value }, b.category as (typeof CATEGORY_IDS)[number]);
    return c.json({ updated });
  });

  // ---------- Approvals & time-blocking ----------
  api.get("/approvals", async (c) =>
    c.json(await listApprovals(deps.db, ["pending", "executed", "failed", "declined", "expired", "uncertain"], 20)),
  );
  api.post("/approvals/:id", async (c) => {
    if (!deps.decideApproval) throw new HttpError(503, "approvals unavailable");
    const { decision } = await body(c, z.object({ decision: z.enum(["approve", "decline"]) }));
    try {
      return c.json(await deps.decideApproval(c.req.param("id"), decision));
    } catch (err) {
      throw new HttpError(409, (err as Error).message);
    }
  });
  /** Rebuild today's timetable from now (same priorities): the dashboard's "Reshuffle" button. */
  api.post("/schedule/rebuild", async (c) => {
    const ctx = await buildDayContext(deps.db, now());
    if (!ctx.plan) throw new HttpError(409, "There's no plan for today yet. Run the morning brief, or tell Steward what matters today.");
    const { schedule } = await reschedule(deps.db, ctx, "reshuffled from the dashboard");
    return c.json(schedule);
  });
  /** The next 7 days: today (committed) + tentative later days, and deadline risk per task (Today's "This week", Tasks badges). */
  api.get("/outlook", async (c) => {
    const ctx = await buildDayContext(deps.db, now());
    const [outlook, risks] = await Promise.all([getOutlook(deps.db, ctx), deadlineRisks(deps.db, ctx)]);
    return c.json({ ...outlook, risks });
  });
  /** Unpin a block from today's timetable (the pin icon on Today); rebuilds the rest of the day. */
  api.post("/schedule/pins/:id/unpin", async (c) => {
    const ctx = await buildDayContext(deps.db, now());
    try {
      const { schedule } = await unpinBlock(deps.db, ctx, { pinId: c.req.param("id") });
      return c.json(schedule);
    } catch (err) {
      throw new HttpError(404, (err as Error).message);
    }
  });
  api.post("/time-blocks/propose", async (c) => {
    const ctx = await buildDayContext(deps.db, now());
    const blocks = proposeBlocksForPlan(ctx);
    if (!blocks.length) throw new HttpError(409, "Nothing to block: no unfinished priorities, or no free time left today.");
    const summary = `Add ${blocks.length} focus block${blocks.length > 1 ? "s" : ""} for today's priorities:\n${blocks
      .map((b) => `• ${formatLocalShort(new Date(b.start), ctx.tz)}–${formatLocalShort(new Date(b.end), ctx.tz).slice(-5)} ${b.title}`)
      .join("\n")}`;
    const a = await proposeApproval(deps.db, { kind: "calendar_blocks", summary, payload: { blocks } }, now());
    await deps.requestApproval?.(a.id, summary);
    return c.json(a, 201);
  });

  // ---------- Reviews & insights ----------
  api.get("/review", async (c) => {
    const p = await getProfile(deps.db);
    const day = c.req.query("week") ?? localDate(now(), p.timezone);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, "week must be YYYY-MM-DD");
    const ws = weekStartOf(day, p.settings.weekStartsOn);
    const [metrics, review, thisPlan, nextPlan, insightRows, history] = await Promise.all([
      computeWeekMetrics(deps.db, ws, now()),
      getReview(deps.db, "week", ws),
      weeklyPlanFor(deps.db, ws),
      weeklyPlanFor(deps.db, nextWeekStart(ws)),
      listInsights(deps.db, ["proposed", "confirmed"]),
      listReviews(deps.db, "week", 20),
    ]);
    return c.json({
      weekStart: ws,
      days: weekDays(ws),
      metrics,
      review,
      plans: { thisWeek: thisPlan, nextWeek: nextPlan },
      insights: insightRows,
      history: history.map((r) => ({ id: r.id, periodStart: r.periodStart, createdAt: r.createdAt })),
    });
  });
  api.patch("/insights/:id", async (c) => {
    const { action } = await body(c, z.object({ action: z.enum(["confirm", "reject", "retire"]) }));
    return c.json(await respondInsight(deps.db, c.req.param("id"), action, now()));
  });
  // ---------- Memory (what Steward remembers about you) ----------
  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const untilToDate = async (d: string | null | undefined) =>
    d === undefined ? undefined : d === null ? null : localToDate(d, "23:59", (await getProfile(deps.db)).timezone);
  api.get("/memory", async (c) => {
    const [pending, current, archive, profile] = await Promise.all([
      pendingMemories(deps.db),
      currentMemories(deps.db, now(), 1000),
      memoryArchive(deps.db, now()),
      getProfile(deps.db),
    ]);
    return c.json({ pending, current, archive, manualMd: profile.manualMd });
  });
  api.post("/memory", async (c) => {
    const b = await body(c, z.object({ text: z.string().min(3).max(300), kind: z.enum(MEMORY_KINDS), until: day.nullable().optional() }));
    // Typed by you in the signed-in dashboard, so no quote is needed.
    const r = await remember(deps.db, { text: b.text, kind: b.kind, source: "dashboard", expiresAt: (await untilToDate(b.until)) ?? null }, now());
    return c.json(r);
  });
  api.post("/memory/:id/decide", async (c) => {
    const { decision } = await body(c, z.object({ decision: z.enum(["confirm", "reject"]) }));
    return c.json(await decideMemory(deps.db, c.req.param("id"), decision, now()));
  });
  api.patch("/memory/:id", async (c) => {
    const b = await body(c, z.object({ text: z.string().min(3).max(300).optional(), kind: z.enum(MEMORY_KINDS).optional(), until: day.nullable().optional() }));
    return c.json(await editMemory(deps.db, c.req.param("id"), { text: b.text, kind: b.kind, expiresAt: await untilToDate(b.until) }, now()));
  });
  api.post("/memory/:id/retire", async (c) => {
    const { reason } = await body(c, z.object({ reason: z.enum(["outdated", "wrong", "user"]).default("user") }));
    return c.json(await retireMemory(deps.db, c.req.param("id"), reason, now()));
  });
  api.post("/memory/:id/restore", async (c) => c.json(await restoreMemory(deps.db, c.req.param("id"), now())));
  /** What background tasks saved on their own (memories, routines, notes still in use), with the task titles. */
  api.get("/memory/saved-by-tasks", async (c) => c.json(await savedByTasks(deps.db)));
  // ---------- Learned routines + picture of you (core/services/routines.ts, user-model.ts) ----------
  api.get("/routines", async (c) => {
    const rows = await listRoutines(deps.db, ["proposed", "active", "archived"]);
    return c.json({
      proposed: rows.filter((r) => r.status === "proposed"),
      active: rows.filter((r) => r.status === "active"),
      archived: rows.filter((r) => r.status === "archived").sort((a, b) => (b.archivedAt?.getTime() ?? 0) - (a.archivedAt?.getTime() ?? 0)),
    });
  });
  api.post("/routines/:id/decide", async (c) => {
    const { decision } = await body(c, z.object({ decision: z.enum(["confirm", "reject"]) }));
    return c.json(await decideRoutine(deps.db, c.req.param("id"), decision, now()));
  });
  const routineStep = z.object({ text: z.string().min(2).max(240), tool: z.string().max(60).optional(), argsHint: z.string().max(160).optional() });
  api.patch("/routines/:id", async (c) => {
    const b = await body(
      c,
      z.object({ name: z.string().min(3).max(80).optional(), whenToUse: z.string().max(200).optional(), triggers: z.array(z.string().max(80)).max(5).optional(), steps: z.array(routineStep).min(1).max(12).optional() }),
    );
    return c.json(await updateRoutine(deps.db, c.req.param("id"), b, now()));
  });
  api.post("/routines/:id/archive", async (c) => c.json(await archiveRoutine(deps.db, c.req.param("id"), now())));
  api.post("/routines/:id/restore", async (c) => c.json(await restoreRoutine(deps.db, c.req.param("id"), now())));
  api.get("/picture", async (c) => c.json(await pictureOfYou(deps.db)));
  /** "Add to Manual of Me" (confirms a waiting hypothesis first: pressing it is the user's OK). */
  api.post("/picture/:id/manual", async (c) => {
    const id = await resolveMemoryId(deps.db, c.req.param("id"));
    if ((await pendingMemories(deps.db)).some((m) => m.id === id)) await decideMemory(deps.db, id, "confirm", now());
    return c.json(await addPatternToManual(deps.db, id));
  });
  /** Everything Steward knows about you, as one JSON file. */
  api.get("/memory/export", async (c) => {
    const [profile, memories, allNotes] = await Promise.all([getProfile(deps.db), deps.db.select().from(insights), deps.db.select().from(notes)]);
    c.header("content-disposition", `attachment; filename="steward-memory-${localDate(now(), profile.timezone)}.json"`);
    return c.json({
      exportedAt: now().toISOString(),
      manualOfMe: profile.manualMd,
      memories,
      notes: allNotes.map(({ search: _s, ...n }) => n),
    });
  });

  api.put("/weekly-plan/:weekStart", async (c) => {
    const ws = c.req.param("weekStart");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ws)) throw new HttpError(400, "weekStart must be YYYY-MM-DD");
    const b = await body(
      c,
      z.object({
        priorities: z.array(z.object({ title: z.string().min(1).max(200), why: z.string().max(300).optional(), goalId: z.string().optional() })).max(3),
        accepted: z.boolean(),
      }),
    );
    const prev = await weeklyPlanFor(deps.db, ws);
    return c.json(await saveWeeklyPlan(deps.db, ws, { ...b, reviewId: prev?.reviewId }));
  });

  // ---------- Discovery sources ----------
  api.get("/feeds", async (c) => c.json(await listFeeds(deps.db)));
  api.post("/feeds", async (c) => {
    const b = await body(c, z.object({ url: z.string().url(), title: z.string().max(120).optional(), trackId: z.string().nullable().optional() }));
    try {
      assertSafeUrl(b.url);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    return c.json(await addFeed(deps.db, b), 201);
  });
  api.delete("/feeds/:id", async (c) => {
    await removeFeed(deps.db, c.req.param("id"));
    return c.json({ ok: true });
  });

  // ---------- Learning ----------
  api.get("/learning", async (c) => {
    const [overview, tracks, items, takeaways] = await Promise.all([
      learningOverview(deps.db, now()),
      listTracks(deps.db, ["active", "paused"]),
      listLearningItems(deps.db, { statuses: ["suggested", "backlog", "queued", "in_progress"], limit: 300 }),
      recentTakeaways(deps.db, 15),
    ]);
    return c.json({ overview, tracks, items, takeaways });
  });
  api.post("/learning/links", async (c) => {
    if (!deps.capture) throw new HttpError(503, "link saving unavailable");
    const { url, note } = await body(c, z.object({ url: z.string().url(), note: z.string().max(500).optional() }));
    return c.json(await deps.capture(url, note ?? null), 201);
  });
  api.post("/learning/items", async (c) => {
    const b = await body(
      c,
      z.object({ title: z.string().min(1).max(300), type: z.enum(LEARNING_ITEM_TYPES), estMin: z.number().int().positive().optional(), trackId: z.string().optional() }),
    );
    return c.json(await addLearningItem(deps.db, { ...b, source: "dashboard" }, now()), 201);
  });
  api.patch("/learning/items/:id", async (c) => {
    const b = await body(
      c,
      z.object({
        status: z.enum(LEARNING_ITEM_STATUSES).optional(),
        trackId: z.string().nullable().optional(),
        takeaway: z.string().max(1000).nullable().optional(),
        rating: z.number().int().min(1).max(5).nullable().optional(),
        milestoneIndex: z.number().int().min(0).nullable().optional(),
      }),
    );
    const { status, ...rest } = b;
    if (status !== "in_progress") return c.json(await updateLearningItem(deps.db, c.req.param("id"), b, now()));
    // Starting from the dashboard gets the same session goal + check questions as the chat button.
    if (Object.values(rest).some((v) => v !== undefined)) await updateLearningItem(deps.db, c.req.param("id"), rest, now());
    const { item } = await startLearningSession({ db: deps.db, llm: deps.llm?.() }, c.req.param("id"), now());
    return c.json(item);
  });
  const trackBody = z.object({
    title: z.string().min(1).max(120),
    why: z.string().max(400).nullable().optional(),
    goalId: z.string().nullable().optional(),
    milestones: z.array(z.string().min(1).max(160)).max(12).optional(),
  });
  api.post("/learning/tracks", async (c) => c.json(await createTrack(deps.db, await body(c, trackBody)), 201));
  api.patch("/learning/tracks/:id", async (c) => {
    const b = await body(
      c,
      trackBody.partial().extend({
        status: z.enum(["active", "paused", "done", "dropped"]).optional(),
        completeMilestones: z.array(z.number().int().min(0)).optional(),
        reopenMilestones: z.array(z.number().int().min(0)).optional(),
        addMilestones: z.array(z.string().min(1)).optional(),
      }),
    );
    return c.json(await updateTrack(deps.db, c.req.param("id"), b));
  });
  api.post("/learning/tracks/:id/suggest", async (c) => {
    if (!deps.recommend) throw new HttpError(503, "recommendations unavailable");
    return c.json(await deps.recommend(c.req.param("id")));
  });

  // ---------- Spaced recall ----------
  api.get("/recall", async (c) => {
    const at = now();
    const [due, status, leeches] = await Promise.all([
      dueRecallCards(deps.db, at, 50, { avoidItemId: c.req.query("avoid") || null }),
      recallStatus(deps.db, at),
      leechRecallCards(deps.db),
    ]);
    return c.json({ due, status, leeches });
  });
  api.post("/recall/:id/reveal", async (c) => {
    const card = await getRecallCard(deps.db, c.req.param("id"));
    return c.json({ id: card.id, answer: card.answer, intervals: await previewRecallIntervals(card, now(), (await recallSettings(deps.db)).retention) });
  });
  api.post("/recall/:id/rate", async (c) => {
    const { rating } = await body(c, z.object({ rating: z.enum(RECALL_RATINGS) }));
    const r = await reviewRecallCard(deps.db, c.req.param("id"), rating, now());
    // After a miss: the whole takeaway, its source and one related note (stored vectors only, no model call).
    const missed = rating === "again" ? await missedCardContext(deps.db, r.card.id, deps.semanticModel?.()) : null;
    return c.json({ id: r.card.id, itemId: r.card.learningItemId, dueAt: r.card.dueAt, intervalDays: r.intervalDays, lapsed: r.lapsed, leech: r.leech, missed });
  });
  api.post("/recall/:id/suspend", async (c) => {
    const { suspended } = await body(c, z.object({ suspended: z.boolean().default(true) }));
    const card = await suspendRecallCard(deps.db, c.req.param("id"), suspended, now());
    return c.json({ id: card.id, suspendedAt: card.suspendedAt });
  });
  // Leeches: Rewrite (the user's own wording), Split (cheap model, validated), Drop.
  api.post("/recall/:id/rewrite", async (c) => {
    const b = await body(c, z.object({ prompt: z.string().min(3).max(300), answer: z.string().min(1).max(400).optional() }));
    const card = await getRecallCard(deps.db, c.req.param("id"));
    const answer = b.answer?.trim() || card.answer;
    if (givesAnswerAway(b.prompt, answer)) throw new HttpError(400, "The question gives the answer away; make it something to recall.");
    const row = await rewriteRecallCard(deps.db, card.id, { prompt: b.prompt, answer }, now());
    return c.json({ id: row.id, prompt: row.prompt, dueAt: row.dueAt });
  });
  api.post("/recall/:id/split", async (c) => {
    const card = await getRecallCard(deps.db, c.req.param("id"));
    const [item] = await deps.db.select().from(learningItems).where(eq(learningItems.id, card.learningItemId));
    const parts = item ? await suggestRecallSplit(deps.llm?.(), card, item) : null;
    if (!parts) throw new HttpError(422, "Couldn't find two smaller cards that stay true to your takeaway. Rewrite it in your own words instead.");
    const made = await splitRecallCard(deps.db, card.id, parts, now());
    return c.json({ cards: made.map((m) => ({ id: m.id, prompt: m.prompt, dueAt: m.dueAt })) });
  });
  api.post("/recall/:id/drop", async (c) => {
    const card = await dropRecallCard(deps.db, c.req.param("id"), now());
    return c.json({ id: card.id, droppedAt: card.droppedAt });
  });

  // ---------- Connectors ----------
  api.get("/connectors", async (c) => c.json(await connectorList(listDeps, now(), { request: c })));
  // Settings → General → Public address: what's detected for this browser and what was used last.
  api.get("/public-url", (c) => {
    const explicit = publicUrl.explicit();
    return c.json({
      explicit: explicit?.url ?? null,
      source: explicit?.source ?? null,
      detected: requestOrigin(c),
      lastSeen: publicUrl.lastSeen(),
      effective: publicUrl.forRequest(c),
      background: publicUrl.forBackground(),
    });
  });
  mountSetupRoutes(api, { db: deps.db, now, connectors: () => connectorList(listDeps, now()), ...(deps.models && { aiReady: () => deps.models!.ready() }) });
  if (deps.updates) mountUpdateRoutes(api, { updates: deps.updates });
  if (deps.models) {
    const models = deps.models;
    api.route("/models", modelsApi(() => models));
  }
  api.delete("/connectors/:provider", async (c) => {
    const provider = c.req.param("provider");
    if (provider !== "google") throw new HttpError(400, "unknown connector");
    await deps.store.remove(provider);
    return c.json({ ok: true });
  });

  // ---------- Settings managed from the dashboard (config.ts) ----------
  const cfg = () => {
    if (!deps.config) throw new HttpError(503, "settings are managed on the server here");
    return deps.config;
  };
  const sys = () => {
    if (!deps.system) throw new HttpError(503, "not available here");
    return deps.system;
  };
  api.get("/config", (c) => c.json({ sections: cfg().view() }));
  api.put("/config/:section", async (c) => {
    const section = c.req.param("section") as Section;
    if (!SECTION_IDS.includes(section)) throw new HttpError(404, "unknown settings section");
    const { values } = await body(c, z.object({ values: z.record(z.string(), z.union([z.string().max(5000), z.number(), z.null()])) }));
    if (deps.models && section === "claude") throw new HttpError(410, "AI models moved to Connectors → Models (/api/models).");
    // The chat model is the selection's main model now (Claude connections).
    if (deps.models && section === "chat" && "model" in values) {
      const model = values.model;
      delete values.model;
      if (typeof model === "string" && model.trim()) await deps.models.setChatModel(model);
      if (!Object.keys(values).length) return c.json({ ok: true, sections: cfg().view() });
    }
    const token = values.botToken;
    if (section === "telegram" && typeof token === "string" && token.trim() && deps.system) {
      try {
        await deps.system.validateTelegramToken(token.trim());
      } catch {
        throw new HttpError(400, "Telegram rejected that bot token. Copy it again from @BotFather.");
      }
    }
    try {
      await cfg().update(section, values);
    } catch (err) {
      if (err instanceof ConfigError) throw new HttpError(400, err.message);
      throw err;
    }
    // Keys only: values (secrets) never reach the logs.
    deps.log.info({ section, keys: Object.keys(values) }, "settings changed from the dashboard");
    return c.json({ ok: true, sections: cfg().view() });
  });
  api.post("/config/telegram/link", (c) => c.json(sys().linkTelegram()));
  api.delete("/config/telegram/link", async (c) => {
    await sys().unlinkTelegram();
    return c.json({ ok: true });
  });
  api.get("/config/whatsapp/status", (c) => c.json(sys().status().whatsapp ?? { state: "off" }));
  api.post("/config/whatsapp/link", async (c) => {
    const { phone } = await body(c, z.object({ phone: z.string().max(30).optional() }));
    const s = sys();
    if (!s.linkWhatsApp) throw new HttpError(503, "WhatsApp isn't available here");
    try {
      await s.linkWhatsApp(phone);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    return c.json(s.status().whatsapp);
  });
  api.delete("/config/whatsapp/link", async (c) => {
    await sys().unlinkWhatsApp?.();
    return c.json({ ok: true });
  });
  api.get("/config/chat-model", (c) => c.json(chatModelView(cfg(), undefined, deps.models?.chatModelInfo())));
  api.post("/config/claude/test", async (c) => {
    if (deps.models) {
      const r = await deps.models.check().catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      return c.json({ ok: r.ok, detail: r.ok ? "The selected model answered." : (r.error ?? "The check failed.") });
    }
    try {
      return c.json({ ok: true, detail: await sys().testClaude() });
    } catch (err) {
      return c.json({ ok: false, detail: err instanceof Error ? err.message.slice(0, 300) : String(err) });
    }
  });
  api.get("/connectors/google/calendars", async (c) => c.json(await listGoogleCalendars(deps.google, deps.store)));
  api.put("/connectors/google/calendars", async (c) => {
    const { ids } = await body(c, z.object({ ids: z.array(z.string()).min(1).max(20) }));
    await deps.store.save("google", { meta: { calendars: ids } });
    return c.json({ ok: true, events: await syncGoogleCalendar(deps.google, deps.store, deps.db, now()) });
  });
  api.post("/connectors/google/sign-in", async (c) => {
    const { write } = await body(c, z.object({ write: z.boolean().optional() }));
    try {
      const s = beginGoogleSignIn(deps.google, googleSignIns, { write, ...signInPlace(c), nowMs: now().getTime() });
      return c.json({ url: s.url, mode: s.mode });
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });
  api.post("/connectors/google/finish", async (c) => {
    const { url } = await body(c, z.object({ url: z.string().min(1).max(4000) }));
    let parsed;
    try {
      parsed = parsePastedCallback(url, googleSignIns, now().getTime());
    } catch (err) {
      if (err instanceof PastedUrlError) throw new HttpError(400, err.message);
      throw err;
    }
    try {
      const { email } = await completeGoogleAuth(deps.google, deps.store, parsed.code, parsed.pending);
      await syncGoogleCalendar(deps.google, deps.store, deps.db, now()).catch((err) => deps.log.warn({ err }, "initial calendar sync failed"));
      return c.json({ ok: true, email: email ?? null });
    } catch (err) {
      deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "google sign-in failed");
      throw new HttpError(400, err instanceof Error ? err.message.slice(0, 300) : "Google sign-in failed");
    }
  });
  api.post("/connectors/google/sync", async (c) =>
    c.json({ events: await syncGoogleCalendar(deps.google, deps.store, deps.db, now()) }),
  );

  if (deps.apps) {
    const appsDeps = { db: deps.db, apps: deps.apps, config: deps.config, publicUrl: (c: RequestLike) => publicUrl.forRequest(c), now, onChange: () => deps.bus?.emit("all") };
    api.route("/mcp-connections", appsApi({ ...appsDeps, onChange: undefined })); // the api middleware already emits
    app.route("/mcp-events", appEventsWebhook(appsDeps));
  }
  app.route("/api", api);
  app.route(
    "/mcp",
    createMcpApp({
      db: deps.db,
      log: deps.log,
      now,
      capture: deps.capture
        ? async (url, o) => {
            const r = (await deps.capture!(url, o.note ?? null)) as { duplicate: boolean; item: { title?: string; status?: string } };
            return `${r.duplicate ? "Already saved" : "Saved"}: "${r.item.title ?? url}" → ${r.item.status ?? "saved"}`;
          }
        : undefined,
      ops: { limits: deps.config ? () => deps.config!.limits() : undefined, connections: () => connectorList(listDeps, now()) },
      onChange: () => deps.bus?.emit("all"),
    }),
  );
  app.route("/ingest", createIngestApp({ db: deps.db, log: deps.log, now, onWake: deps.onWake, onChange: () => deps.bus?.emit("activity") }));

  // Google sign-in. Own (Web) client: redirect to the callback on the address the owner is using
  // (publicUrl.forRequest; the exact redirect is kept with the state). Shared (Desktop) client: PKCE +
  // loopback redirect, landing here directly when the dashboard runs on this machine, otherwise pasted
  // back into the dashboard (POST /api/connectors/google/finish). Every `state` is single use, 15 min.
  app.get("/connectors/google/start", requireAuth, (c) => {
    try {
      const s = beginGoogleSignIn(deps.google, googleSignIns, { write: c.req.query("write") === "1", ...signInPlace(c), nowMs: now().getTime() });
      // The paste flow needs the dashboard open: start it from the Google card there.
      return c.redirect(s.mode === "paste" ? "/connectors?open=google" : s.url);
    } catch (err) {
      return c.redirect(`/connectors?error=${encodeURIComponent(err instanceof Error ? err.message : String(err))}`);
    }
  });
  app.get("/connectors/google/callback", async (c) => {
    const state = c.req.query("state") ?? "";
    if (!authed(c)) {
      // Reached Steward but without the dashboard session (e.g. it's open under another address): paste instead.
      if (googleSignIns.has(state, now().getTime())) return c.html(PASTE_PAGE, 401);
      return c.json({ error: "unauthorized", hint: LOGIN_HINT }, 401);
    }
    const pending = googleSignIns.take(state, now().getTime());
    if (!pending) {
      return c.text(
        "Invalid or expired sign-in state. Start again from Connectors → Google Calendar. (Started from a Steward on another machine? Paste this page's address into that dashboard instead.)",
        400,
      );
    }
    const error = c.req.query("error");
    if (error) return c.redirect(`/connectors?error=${encodeURIComponent(error)}`);
    try {
      await completeGoogleAuth(deps.google, deps.store, c.req.query("code") ?? "", pending);
    } catch (err) {
      deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "google sign-in failed");
      return c.redirect(`/connectors?error=${encodeURIComponent(err instanceof Error ? err.message.slice(0, 200) : "sign-in failed")}`);
    }
    await syncGoogleCalendar(deps.google, deps.store, deps.db, now()).catch((err) => deps.log.warn({ err }, "initial calendar sync failed"));
    deps.bus?.emit("all");
    return c.redirect("/connectors?connected=google");
  });

  // Connected apps: OAuth sign-in comes back here (browser navigation, so the session cookie authenticates it).
  if (deps.apps) {
    const apps = deps.apps;
    app.get("/connectors/mcp/callback", requireAuth, async (c) => {
      const error = c.req.query("error");
      if (error) return c.redirect(`/connectors?app_error=${encodeURIComponent(c.req.query("error_description") ?? error)}`);
      try {
        const conn = await apps.finishSignIn(c.req.query("state") ?? "", c.req.query("code") ?? "");
        deps.bus?.emit("all");
        return c.redirect(`/connectors?app_connected=${encodeURIComponent(conn.name)}`);
      } catch (err) {
        return c.redirect(`/connectors?app_error=${encodeURIComponent(err instanceof Error ? err.message : String(err))}`);
      }
    });
  }

  // ---------- Web app (SPA) ----------
  const dist = deps.webDist;
  if (dist && existsSync(join(dist, "index.html"))) {
    const indexHtml = readFileSync(join(dist, "index.html"), "utf8");
    app.use("/assets/*", serveStatic({ root: dist }));
    app.get("/favicon.svg", serveStatic({ path: join(dist, "favicon.svg") }));
    app.get("*", (c) => c.html(indexHtml));
  } else {
    app.get("/", (c) => c.text("Steward is running. Build the dashboard with `npm run web:build`."));
  }

  return app;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
