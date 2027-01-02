/**
 * Runtime configuration managed from the dashboard.
 *
 * Only bootstrap settings stay in the environment (DATABASE_URL, APP_SECRET, PORT; PUBLIC_URL is
 * optional and doubles as the `server.publicUrl` override, see public-url.ts).
 * Everything else (Telegram, Claude provider and keys, embeddings, Google OAuth client, Nace,
 * spending caps) lives here: encrypted in the `integrations` table with APP_SECRET and applied
 * without a restart (listeners rebuild the affected client).
 *
 * Precedence: an environment variable, if set, wins and the field shows as locked in the
 * dashboard. That keeps existing .env deployments working unchanged.
 */
import {
  EMBEDDING_MODELS,
  EMBEDDING_PROVIDERS,
  type EmbeddingProviderId,
  TRANSCRIPTION_MODELS,
  TRANSCRIPTION_PROVIDERS,
  type TranscriptionProviderId,
  embeddingChoiceLabel,
  transcriptionChoiceLabel,
} from "@steward/brain";
import { z } from "zod";
import type { IntegrationStore, Provider } from "./integrations/store.ts";
import { playlistIdFrom } from "./integrations/youtube-feed.ts";
import { isLoopbackUrl, parseOrigin } from "./public-url.ts";

export type FieldType = "text" | "secret" | "select" | "number";
export type FieldValue = string | number;

export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  /** Environment variable that overrides (and locks) this field. */
  env: string;
  /** Extra environment variables read as fallbacks (not shown). */
  envAliases?: string[];
  /** Environment values that don't count (don't override or lock), e.g. the installer's old localhost PUBLIC_URL. */
  envIgnore?: (raw: string) => boolean;
  default?: FieldValue;
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  help?: string;
  /** Only relevant when another field in the section has one of these values. */
  showIf?: { key: string; in: string[] };
  /**
   * Suggested values that depend on another field (e.g. models per provider). The dashboard shows a
   * dropdown plus "Other…" for any value; without suggestions for the current choice, a text box.
   */
  choices?: { key: string; byValue: Record<string, Array<{ value: string; label: string }>> };
  /** Managed by a dedicated flow (e.g. the Telegram chat link), not the generic form. */
  internal?: boolean;
  /** Validation for values entered in the dashboard. */
  schema: z.ZodType<FieldValue>;
}

const str = (max = 400) => z.string().trim().min(1).max(max);
const BEDROCK = { key: "provider", in: ["bedrock"] };
/** Providers that run through the Vercel AI SDK (brain/src/provider.ts AI_SDK_KINDS). */
const OTHER = ["openai", "google", "openrouter", "ollama", "openai-compatible"];
const OTHER_IF = { key: "provider", in: OTHER };

// ---- Embeddings and voice: providers and models come from the catalogs (packages/brain/src/catalog) ----
const EMB_IDS = EMBEDDING_PROVIDERS.map((p) => p.id);
/** The own-key field for each embeddings provider that takes a key (Voyage keeps its original field). */
export const EMBEDDING_KEY_FIELD: Partial<Record<EmbeddingProviderId, string>> = {
  voyage: "voyageApiKey",
  openai: "openaiApiKey",
  google: "googleApiKey",
  mistral: "mistralApiKey",
  cohere: "cohereApiKey",
  jina: "jinaApiKey",
  fireworks: "fireworksApiKey",
  "openai-compatible": "compatibleApiKey",
};
const EMB_KEY_ENV: Record<string, string> = {
  voyage: "VOYAGE_API_KEY",
  openai: "EMBEDDINGS_OPENAI_API_KEY",
  google: "EMBEDDINGS_GOOGLE_API_KEY",
  mistral: "EMBEDDINGS_MISTRAL_API_KEY",
  cohere: "EMBEDDINGS_COHERE_API_KEY",
  jina: "EMBEDDINGS_JINA_API_KEY",
  fireworks: "EMBEDDINGS_FIREWORKS_API_KEY",
  "openai-compatible": "EMBEDDINGS_API_KEY",
};
const embeddingKeyFields: FieldDef[] = Object.entries(EMBEDDING_KEY_FIELD).map(([id, key]) => {
  const p = EMBEDDING_PROVIDERS.find((x) => x.id === id)!;
  const local = id === "openai-compatible";
  return {
    key: key!,
    label: local ? "API key (optional)" : `${p.label} API key`,
    type: "secret" as const,
    env: EMB_KEY_ENV[id]!,
    help: local
      ? "Only if your server checks one."
      : `${p.keyUrl ? `Get one at ${p.keyUrl.replace(/^https:\/\//, "")}. ` : ""}Leave empty to use the key from your ${p.label} model connection.`,
    showIf: { key: "provider", in: id === "voyage" ? ["auto", "voyage"] : [id] },
    schema: str(500),
  };
});
const VOICE_IDS = TRANSCRIPTION_PROVIDERS.map((p) => p.id);
/** Own-key fields for the voice providers added with the catalog; OpenAI, Groq and your own server keep the shared `apiKey`. */
export const VOICE_KEY_FIELD: Partial<Record<TranscriptionProviderId, string>> = {
  deepgram: "deepgramApiKey",
  elevenlabs: "elevenlabsApiKey",
  mistral: "mistralApiKey",
  google: "googleApiKey",
  assemblyai: "assemblyaiApiKey",
};
const voiceKeyFields: FieldDef[] = Object.entries(VOICE_KEY_FIELD).map(([id, key]) => {
  const p = TRANSCRIPTION_PROVIDERS.find((x) => x.id === id)!;
  return {
    key: key!,
    label: `${p.label} API key`,
    type: "secret" as const,
    env: `STEWARD_VOICE_${id.toUpperCase()}_API_KEY`,
    help: `${p.keyUrl ? `Get one at ${p.keyUrl.replace(/^https:\/\//, "")}. ` : ""}Leave empty to use the key from your ${p.label} model connection.`,
    showIf: { key: "provider", in: [id] },
    schema: str(500),
  };
});

export const SECTIONS = {
  // ---- Where Steward is reached (public-url.ts). Empty = worked out from the browser's address. ----
  server: [
    {
      key: "publicUrl",
      label: "Public address (optional)",
      type: "text",
      env: "PUBLIC_URL",
      envIgnore: isLoopbackUrl,
      placeholder: "https://steward.example.com",
      help: "Leave empty: Steward uses the address you open it at, including a domain behind your own reverse proxy. Set it only if sign-in links sent in chat or OAuth redirects should always use one address.",
      schema: z
        .string()
        .trim()
        .max(300)
        .refine((v) => parseOrigin(v) !== null, "enter just the address, like https://steward.example.com (http or https, no path)")
        .transform((v) => parseOrigin(v)!),
    },
  ],
  telegram: [
    {
      key: "botToken",
      label: "Bot token",
      type: "secret",
      env: "TELEGRAM_BOT_TOKEN",
      placeholder: "123456789:AA…",
      help: "Create a bot with @BotFather (/newbot) and paste its token.",
      schema: z.string().trim().regex(/^\d{5,}:[A-Za-z0-9_-]{30,}$/, "doesn't look like a bot token from @BotFather"),
    },
    { key: "chatId", label: "Linked chat", type: "number", env: "TELEGRAM_ALLOWED_CHAT_ID", internal: true, schema: z.number().int() },
  ],
  // ---- Legacy AI provider settings. Since Connectors → Models (model-connections.ts) these are read
  // once at boot and migrated into a model connection + selection; env vars here still define the
  // server-managed ("lockedByEnv") connection. PUT /api/config/claude is refused (410).
  claude: [
    {
      key: "provider",
      label: "AI provider",
      type: "select",
      env: "STEWARD_PROVIDER",
      default: "anthropic",
      options: [
        { value: "anthropic", label: "Claude API (Anthropic) · recommended" },
        { value: "bedrock", label: "Amazon Bedrock (your AWS account)" },
        { value: "openai", label: "OpenAI" },
        { value: "google", label: "Google Gemini" },
        { value: "openrouter", label: "OpenRouter (hundreds of models, one key)" },
        { value: "ollama", label: "Ollama (models on your own computer)" },
        { value: "openai-compatible", label: "Other OpenAI-compatible API (Groq, DeepSeek, Mistral, LM Studio, vLLM…)" },
      ],
      help: "Steward is built and tested on Claude. Other providers work through the Vercel AI SDK, without Claude's prompt caching and web research, and with quality that depends on the model.",
      schema: z.enum(["anthropic", "bedrock", "openai", "google", "openrouter", "ollama", "openai-compatible"]),
    },
    {
      key: "model",
      label: "Main model",
      type: "text",
      env: "STEWARD_MODEL",
      placeholder: "the provider's model id",
      help: "Used for chat, plans and reviews. Pick a capable model with tool calling.",
      showIf: OTHER_IF,
      schema: str(200),
    },
    {
      key: "fastModel",
      label: "Fast model (optional)",
      type: "text",
      env: "STEWARD_FAST_MODEL",
      placeholder: "same as main if empty",
      help: "Used for cheap background work: classifying activity, memory suggestions.",
      showIf: OTHER_IF,
      schema: str(200),
    },
    {
      key: "providerApiKey",
      label: "API key",
      type: "secret",
      env: "STEWARD_PROVIDER_API_KEY",
      help: "Not needed for Ollama. OpenAI and Gemini also read OPENAI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY from the server environment.",
      showIf: { key: "provider", in: ["openai", "google", "openrouter", "openai-compatible"] },
      schema: str(500),
    },
    {
      key: "baseUrl",
      label: "Base URL",
      type: "text",
      env: "STEWARD_PROVIDER_BASE_URL",
      placeholder: "http://localhost:11434/v1",
      help: "Ollama: http://localhost:11434/v1 (from Docker: http://host.docker.internal:11434/v1). Other APIs: their OpenAI-compatible endpoint.",
      showIf: { key: "provider", in: ["ollama", "openai-compatible"] },
      schema: z.string().trim().url("enter a full URL like http://localhost:11434/v1"),
    },
    {
      key: "images",
      label: "Images",
      type: "select",
      env: "STEWARD_MODEL_IMAGES",
      default: "on",
      options: [
        { value: "on", label: "The main model can see images" },
        { value: "off", label: "Text only (photos get a short explanation)" },
      ],
      help: "Most OpenAI, Gemini and OpenRouter models take photos; many local models don't. With text only, Steward keeps the caption and says it can't see the image.",
      showIf: OTHER_IF,
      schema: z.enum(["on", "off"]),
    },
    {
      key: "anthropicApiKey",
      label: "Claude API key",
      type: "secret",
      env: "ANTHROPIC_API_KEY",
      placeholder: "sk-ant-…",
      help: "From the Claude Console, for the Claude API provider. With any other provider you can leave it empty: learning recommendations search with Exa or Firecrawl, and use this key (Claude's web search) only when neither is connected.",
      schema: z.string().trim().regex(/^sk-ant-[A-Za-z0-9_-]{20,}$/, "expected a key starting with sk-ant-"),
    },
    {
      key: "awsRegion",
      label: "AWS region",
      type: "text",
      env: "AWS_REGION",
      envAliases: ["AWS_DEFAULT_REGION"],
      placeholder: "us-east-1",
      showIf: BEDROCK,
      schema: z.string().trim().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "expected a region like us-east-1"),
    },
    {
      key: "bedrockApiKey",
      label: "Bedrock API key",
      type: "secret",
      env: "AWS_BEARER_TOKEN_BEDROCK",
      help: "Use a Bedrock API key, or an access key pair below. Leave all empty to use the server's AWS profile or instance role.",
      showIf: BEDROCK,
      schema: str(4000),
    },
    { key: "awsAccessKeyId", label: "AWS access key ID", type: "text", env: "AWS_ACCESS_KEY_ID", showIf: BEDROCK, schema: z.string().trim().regex(/^[A-Z0-9]{16,128}$/, "expected an access key ID like AKIA…") },
    { key: "awsSecretAccessKey", label: "AWS secret access key", type: "secret", env: "AWS_SECRET_ACCESS_KEY", showIf: BEDROCK, schema: str(200) },
    { key: "awsProfile", label: "AWS profile (optional)", type: "text", env: "AWS_PROFILE", showIf: BEDROCK, schema: str(100) },
  ],
  // ---- Chat model + deferred tools (Claude providers only; the Connectors page shows a dedicated picker) ----
  chat: [
    {
      key: "model",
      label: "Chat model",
      type: "text",
      env: "STEWARD_CHAT_MODEL",
      default: "claude-opus-5-5",
      help: "Claude model for chat replies: claude-opus-5-5 (best), claude-sonnet-5-5 (balanced), claude-haiku-5-5 (economy) or any Claude model id. Switching starts a fresh prompt cache.",
      schema: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]{2,199}$/, "expected a Claude model id like claude-sonnet-5-5"),
    },
    {
      key: "deferTools",
      label: "Load rarely used tools on demand (experimental)",
      type: "select",
      env: "STEWARD_DEFER_TOOLS",
      default: "off",
      options: [
        { value: "off", label: "Off" },
        { value: "on", label: "On (Claude API only)" },
      ],
      help: "Keeps about 25 everyday tools loaded and lets Claude search for the rest. Run npm run eval before and after: keep it only if the pass rate holds and cost per message drops.",
      schema: z.enum(["off", "on"]),
    },
  ],
  // ---- end chat ----
  embeddings: [
    {
      key: "provider",
      label: "Embeddings",
      type: "select",
      env: "EMBEDDINGS_PROVIDER",
      default: "auto",
      options: [
        { value: "auto", label: "Automatic (Titan on Bedrock, Voyage if a key is set)" },
        ...EMBEDDING_PROVIDERS.map((p) => ({ value: p.id, label: `${p.label}${p.privacy.startsWith("Stays") ? " · stays with you" : ""}` })),
        { value: "off", label: "Off (keyword search only)" },
      ],
      help: "Semantic memory finds notes, takeaways and past messages by meaning. Switching model re-indexes your notes in the background; until it finishes, search uses keywords plus whatever is indexed.",
      schema: z.enum(["auto", ...EMB_IDS, "off"] as [string, ...string[]]),
    },
    {
      key: "model",
      label: "Embedding model",
      type: "text",
      env: "EMBEDDINGS_MODEL",
      placeholder: "your server's model id",
      help: "Leave as is for the provider's default. Prices are per million tokens of note text.",
      showIf: { key: "provider", in: EMB_IDS },
      choices: {
        key: "provider",
        byValue: Object.fromEntries(EMB_IDS.map((id) => [id, EMBEDDING_MODELS.filter((m) => m.provider === id).map((m) => ({ value: m.id, label: embeddingChoiceLabel(m) }))])),
      },
      schema: str(200),
    },
    ...embeddingKeyFields,
    {
      key: "baseUrl",
      label: "Server URL",
      type: "text",
      env: "EMBEDDINGS_BASE_URL",
      placeholder: "http://localhost:11434/v1",
      help: "Its OpenAI-compatible endpoint (it must serve /embeddings). Ollama: http://localhost:11434/v1 (from Docker: http://host.docker.internal:11434/v1).",
      showIf: { key: "provider", in: ["ollama", "openai-compatible"] },
      schema: z.string().trim().url("enter a full URL like http://localhost:11434/v1"),
    },
    {
      key: "awsRegion",
      label: "AWS region (optional)",
      type: "text",
      env: "EMBEDDINGS_AWS_REGION",
      placeholder: "same as the AI model",
      help: "Uses the AWS credentials from Connectors → AI model, or the server's AWS profile or instance role.",
      showIf: { key: "provider", in: ["bedrock"] },
      schema: z.string().trim().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "expected a region like us-east-1"),
    },
    {
      key: "pricePerMTokens",
      label: "Price override (USD per million tokens)",
      type: "number",
      env: "EMBEDDINGS_PRICE_PER_M",
      help: "Leave empty to use the catalog price. Set it for a model outside the list so embeddings count toward the daily cap.",
      showIf: { key: "provider", in: EMB_IDS },
      schema: z.number().min(0).max(100),
    },
  ],
  google: [
    {
      key: "clientId",
      label: "OAuth client ID",
      type: "text",
      env: "GOOGLE_CLIENT_ID",
      placeholder: "…apps.googleusercontent.com",
      help: "Optional when this build has built-in Google sign-in. Google Cloud console → Credentials → OAuth client (Web application).",
      schema: z.string().trim().regex(/\.apps\.googleusercontent\.com$/, "expected an ID ending in .apps.googleusercontent.com"),
    },
    { key: "clientSecret", label: "OAuth client secret", type: "secret", env: "GOOGLE_CLIENT_SECRET", schema: str(200) },
  ],
  youtube: [
    {
      key: "playlist",
      label: "Playlist link",
      type: "text",
      env: "STEWARD_YOUTUBE_PLAYLIST",
      placeholder: "https://www.youtube.com/playlist?list=PL…",
      help: "A public or unlisted playlist. No Google sign-in needed; Steward reads its feed every 30 minutes.",
      schema: z
        .string()
        .trim()
        .max(400)
        .superRefine((v, ctx) => {
          try {
            playlistIdFrom(v);
          } catch (err) {
            ctx.addIssue({ code: "custom", message: err instanceof Error ? err.message : "not a YouTube playlist link" });
          }
        }),
    },
  ],
  whatsapp: [
    {
      key: "enabled",
      label: "WhatsApp",
      type: "select",
      env: "WHATSAPP_ENABLED",
      default: "off",
      options: [
        { value: "off", label: "Off" },
        { value: "on", label: "On (linked device on a spare number)" },
      ],
      help: "Unofficial: Steward runs as a linked device (like WhatsApp Web) on a second number. WhatsApp may ban numbers used by bots, so never link your main number.",
      schema: z.enum(["off", "on"]),
    },
    {
      key: "ownerNumber",
      label: "Your number (the only one Steward answers)",
      type: "text",
      env: "WHATSAPP_OWNER_NUMBER",
      placeholder: "+91 98765 43210",
      help: "Your primary number with country code. Messages from any other number are ignored.",
      showIf: { key: "enabled", in: ["on"] },
      schema: z
        .string()
        .transform((v) => v.replace(/[\s()+-]/g, ""))
        .pipe(z.string().regex(/^\d{8,15}$/, "enter the full number with country code, e.g. +91 98765 43210")),
    },
    {
      key: "proactiveChannel",
      label: "Send briefs, nudges and reviews to",
      type: "select",
      env: "STEWARD_PROACTIVE_CHANNEL",
      default: "auto",
      options: [
        { value: "auto", label: "Automatic (WhatsApp when connected, else Telegram)" },
        { value: "whatsapp", label: "WhatsApp (Telegram if WhatsApp is down)" },
        { value: "telegram", label: "Telegram" },
        { value: "both", label: "Both" },
      ],
      schema: z.enum(["auto", "whatsapp", "telegram", "both"]),
    },
  ],
  voice: [
    {
      key: "provider",
      label: "Voice notes",
      type: "select",
      env: "STEWARD_VOICE_PROVIDER",
      default: "off",
      options: [{ value: "off", label: "Off" }, ...TRANSCRIPTION_PROVIDERS.map((p) => ({ value: p.id, label: p.id === "openai-compatible" ? `${p.label}: audio stays local` : p.label }))],
      help: "Send voice notes on Telegram or WhatsApp; Steward transcribes them and answers like a typed message. The audio is discarded after transcription.",
      schema: z.enum(["off", ...VOICE_IDS] as [string, ...string[]]),
    },
    {
      key: "apiKey",
      label: "API key",
      type: "secret",
      env: "STEWARD_VOICE_API_KEY",
      help: "OpenAI or Groq key; leave empty to use the key from your OpenAI or Groq model connection. Local servers usually don't need one.",
      showIf: { key: "provider", in: ["openai", "groq", "openai-compatible"] },
      schema: str(500),
    },
    ...voiceKeyFields,
    {
      key: "baseUrl",
      label: "Server URL",
      type: "text",
      env: "STEWARD_VOICE_BASE_URL",
      placeholder: "http://host.docker.internal:8000/v1",
      help: "Its OpenAI-compatible endpoint (it must serve /audio/transcriptions).",
      showIf: { key: "provider", in: ["openai-compatible"] },
      schema: z.string().trim().url("enter a full URL like http://localhost:8000/v1"),
    },
    {
      key: "model",
      label: "Transcription model",
      type: "text",
      env: "STEWARD_VOICE_MODEL",
      placeholder: "your server's model id",
      help: "Leave as is for the provider's recommended model.",
      showIf: { key: "provider", in: VOICE_IDS },
      choices: {
        key: "provider",
        byValue: Object.fromEntries(VOICE_IDS.map((id) => [id, TRANSCRIPTION_MODELS.filter((m) => m.provider === id).map((m) => ({ value: m.id, label: transcriptionChoiceLabel(m) }))])),
      },
      schema: str(200),
    },
    {
      key: "language",
      label: "Language (optional)",
      type: "text",
      env: "STEWARD_VOICE_LANGUAGE",
      placeholder: "auto-detect; or a code like en, hi",
      help: "Setting it helps accuracy if you always speak one language.",
      showIf: { key: "provider", in: VOICE_IDS },
      schema: z.string().trim().regex(/^[a-z]{2,3}$/, "a 2-3 letter language code like en"),
    },
    {
      key: "pricePerMinute",
      label: "Price override (USD per audio minute)",
      type: "number",
      env: "STEWARD_VOICE_PRICE_PER_MIN",
      help: "Leave empty to use the catalog price. Set it for a model outside the list; 0 for a local server.",
      showIf: { key: "provider", in: VOICE_IDS },
      schema: z.number().min(0).max(10),
    },
  ],
  // Web data for the chat tools (brain/src/tools-web.ts): Exa for search, Firecrawl for reading a page.
  exa: [
    {
      key: "apiKey",
      label: "Exa API key",
      type: "secret",
      env: "EXA_API_KEY",
      help: "Web search for chat (\"look up…\"). Get a key at dashboard.exa.ai/api-keys; about $0.008 per search. Counts toward the daily cap.",
      schema: z.string().trim().min(8).max(200),
    },
  ],
  firecrawl: [
    {
      key: "apiKey",
      label: "Firecrawl API key",
      type: "secret",
      env: "FIRECRAWL_API_KEY",
      placeholder: "fc-…",
      help: "Reads a web page you share (\"summarise this link\"). Get a key at firecrawl.dev/app/api-keys. A self-hosted Firecrawl may not need one.",
      schema: z.string().trim().min(8).max(200),
    },
    {
      key: "baseUrl",
      label: "Firecrawl server",
      type: "text",
      env: "FIRECRAWL_API_URL",
      default: "https://api.firecrawl.dev",
      help: "Leave as is for Firecrawl's cloud, or point it at your self-hosted Firecrawl.",
      schema: z.string().trim().url().max(300),
    },
    {
      key: "pricePerPageUsd",
      label: "Estimated cost per page (USD)",
      type: "number",
      env: "FIRECRAWL_PRICE_PER_PAGE_USD",
      default: 0.002,
      help: "For the daily spend cap (one page = one Firecrawl credit). 0 for a self-hosted server.",
      schema: z.number().min(0).max(1),
    },
  ],
  // ---- Connected apps (Steward as an MCP client; mcp-client.ts). The connections themselves live in mcp_connections. ----
  apps: [
    {
      key: "maxTools",
      label: "Connected app tools loaded up front in chat",
      type: "number",
      env: "STEWARD_MCP_MAX_TOOLS",
      default: 0,
      help: "0 (default): no app tool takes up room in every message. Steward finds the one it needs with app_tools_search and runs it with app_call, so the chat's tool list stays fixed (cheaper, better prompt caching) however many apps you connect. A higher number sends that many app tools with every message (in a fixed order), saving a search step at the cost of context. With deferred tools on, they're all loaded on demand.",
      schema: z.number().int().min(0).max(100),
    },
    {
      key: "events",
      label: "App events (MCP Events, experimental)",
      type: "select",
      env: "STEWARD_MCP_EVENTS",
      default: "off",
      options: [
        { value: "off", label: "Off" },
        { value: "on", label: "On (webhook receiver only)" },
      ],
      help: "Accept signed MCP Events webhooks at /mcp-events/<connection id>. Subscribing isn't supported by the MCP SDK yet.",
      schema: z.enum(["off", "on"]),
    },
  ],
  // ---- end apps ----
  nace: [
    { key: "apiKey", label: "Nace API key", type: "secret", env: "NACE_API_KEY", placeholder: "nace_sk_…", schema: z.string().trim().regex(/^nace_sk_[A-Za-z0-9_-]{8,}$/, "expected a key starting with nace_sk_") },
  ],
  limits: [
    {
      key: "dailyBudgetUsd",
      label: "Daily AI spend cap (USD)",
      type: "number",
      env: "DAILY_LLM_BUDGET_USD",
      default: 2,
      help: "Replies from the model pause for the rest of the day once estimated spend reaches this. Shortcuts keep working.",
      schema: z.number().min(0.1).max(100),
    },
    {
      key: "proactiveBudgetUsd",
      label: "Background work allowance (USD)",
      type: "number",
      env: "PROACTIVE_DAILY_BUDGET_USD",
      default: 0.5,
      help: "Part of the daily cap that briefs, nudges and other background work may use.",
      schema: z.number().min(0).max(100),
    },
  ],
  // ---- Updates (updates.ts): the only call Steward makes to GitHub. ----
  updates: [
    {
      key: "check",
      label: "Check for new versions",
      type: "select",
      env: "STEWARD_UPDATE_CHECK",
      default: "on",
      options: [
        { value: "on", label: "On (once a day)" },
        { value: "off", label: "Off" },
      ],
      help: "Asks GitHub once a day for the latest Steward release, and shows it here and in the sidebar. Nothing about you is sent. Off means no calls at all.",
      schema: z.enum(["on", "off"]),
    },
  ],
} satisfies Record<string, FieldDef[]>;

export type Section = keyof typeof SECTIONS;
export const SECTION_IDS = Object.keys(SECTIONS) as Section[];

export interface SectionValues {
  server: { publicUrl?: string };
  telegram: { botToken?: string; chatId?: number };
  claude: {
    provider: "anthropic" | "bedrock" | "openai" | "google" | "openrouter" | "ollama" | "openai-compatible";
    model?: string;
    fastModel?: string;
    providerApiKey?: string;
    baseUrl?: string;
    images: "on" | "off";
    anthropicApiKey?: string;
    awsRegion?: string;
    bedrockApiKey?: string;
    awsAccessKeyId?: string;
    awsSecretAccessKey?: string;
    awsProfile?: string;
  };
  chat: { model: string; deferTools: "off" | "on" };
  embeddings: {
    provider: "auto" | EmbeddingProviderId | "off";
    model?: string;
    voyageApiKey?: string;
    openaiApiKey?: string;
    googleApiKey?: string;
    mistralApiKey?: string;
    cohereApiKey?: string;
    jinaApiKey?: string;
    fireworksApiKey?: string;
    compatibleApiKey?: string;
    baseUrl?: string;
    awsRegion?: string;
    pricePerMTokens?: number;
  };
  google: { clientId?: string; clientSecret?: string };
  youtube: { playlist?: string };
  whatsapp: { enabled: "off" | "on"; ownerNumber?: string; proactiveChannel: "auto" | "whatsapp" | "telegram" | "both" };
  voice: {
    provider: "off" | TranscriptionProviderId;
    apiKey?: string;
    deepgramApiKey?: string;
    elevenlabsApiKey?: string;
    mistralApiKey?: string;
    googleApiKey?: string;
    assemblyaiApiKey?: string;
    baseUrl?: string;
    model?: string;
    language?: string;
    pricePerMinute?: number;
  };
  nace: { apiKey?: string };
  exa: { apiKey?: string };
  firecrawl: { apiKey?: string; baseUrl: string; pricePerPageUsd: number };
  apps: { maxTools: number; events: "off" | "on" };
  limits: { dailyBudgetUsd: number; proactiveBudgetUsd: number };
  updates: { check: "on" | "off" };
}

export type Source = "env" | "dashboard" | "default" | "unset";

/** What the dashboard sees. Secret values never leave the server. */
export interface FieldView {
  key: string;
  label: string;
  type: FieldType;
  env: string;
  source: Source;
  isSet: boolean;
  value: FieldValue | null;
  options?: FieldDef["options"];
  placeholder?: string;
  help?: string;
  showIf?: FieldDef["showIf"];
  choices?: FieldDef["choices"];
}

export class ConfigError extends Error {}

/** Nace's key predates this module and keeps its storage row. */
const storageKey = (s: Section): Provider => (s === "nace" ? "nace" : `config.${s}`);

type Stored = Record<string, FieldValue>;
type Listener = (section: Section) => void | Promise<void>;

export class RuntimeConfig {
  private stored = new Map<Section, Stored>();
  private listeners: Listener[] = [];

  private constructor(
    private store: IntegrationStore,
    private env: Record<string, string | undefined>,
  ) {}

  static async load(store: IntegrationStore, env: Record<string, string | undefined> = process.env): Promise<RuntimeConfig> {
    const cfg = new RuntimeConfig(store, Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== "")));
    for (const s of SECTION_IDS) {
      const row = await store.get<Stored>(storageKey(s));
      cfg.stored.set(s, row?.credentials ?? {});
    }
    return cfg;
  }

  private def(section: Section, key: string): FieldDef {
    const d = (SECTIONS[section] as FieldDef[]).find((f) => f.key === key);
    if (!d) throw new ConfigError(`unknown setting ${section}.${key}`);
    return d;
  }

  private fromEnv(d: FieldDef): FieldValue | undefined {
    const raw = [d.env, ...(d.envAliases ?? [])].map((k) => this.env[k]).find((v) => v !== undefined && !d.envIgnore?.(v));
    if (raw === undefined) return undefined;
    if (d.type !== "number") return raw;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }

  private resolve(section: Section, d: FieldDef): { value: FieldValue | undefined; source: Source } {
    const e = this.fromEnv(d);
    if (e !== undefined) return { value: e, source: "env" };
    const s = this.stored.get(section)?.[d.key];
    if (s !== undefined) return { value: s, source: "dashboard" };
    if (d.default !== undefined) return { value: d.default, source: "default" };
    return { value: undefined, source: "unset" };
  }

  get<S extends Section>(section: S): SectionValues[S] {
    const out: Record<string, FieldValue | undefined> = {};
    for (const d of SECTIONS[section] as FieldDef[]) out[d.key] = this.resolve(section, d).value;
    return out as SectionValues[S];
  }

  limits() {
    const l = this.get("limits");
    return { dailyBudgetUsd: l.dailyBudgetUsd, proactiveBudgetUsd: Math.min(l.proactiveBudgetUsd, l.dailyBudgetUsd) };
  }

  isEnvLocked(section: Section, key: string): boolean {
    return this.fromEnv(this.def(section, key)) !== undefined;
  }

  view(): Record<Section, FieldView[]> {
    const out = {} as Record<Section, FieldView[]>;
    for (const s of SECTION_IDS) {
      out[s] = (SECTIONS[s] as FieldDef[])
        .filter((d) => !d.internal)
        .map((d) => {
          const { value, source } = this.resolve(s, d);
          return {
            key: d.key,
            label: d.label,
            type: d.type,
            env: d.env,
            source,
            isSet: value !== undefined,
            value: d.type === "secret" ? null : (value ?? null),
            options: d.options,
            placeholder: d.placeholder,
            help: d.help,
            showIf: d.showIf,
            choices: d.choices,
          };
        });
    }
    return out;
  }

  /** Values saved from the dashboard only (no env, no defaults), including keys no longer in SECTIONS. */
  storedValues(section: Section): Record<string, FieldValue> {
    return { ...(this.stored.get(section) ?? {}) };
  }

  /** The raw environment value of a field (its env var or aliases), if set. */
  envValue(section: Section, key: string): FieldValue | undefined {
    return this.fromEnv(this.def(section, key));
  }

  /**
   * Update a section from the dashboard. `null` or "" clears a value; omitted keys are kept
   * (so secrets don't need re-entering). Env-locked and internal fields are rejected.
   */
  async update(section: Section, values: Record<string, unknown>, opts: { internal?: boolean } = {}): Promise<void> {
    if (!SECTION_IDS.includes(section)) throw new ConfigError(`unknown section ${section}`);
    const next: Stored = { ...(this.stored.get(section) ?? {}) };
    for (const [key, raw] of Object.entries(values)) {
      const d = this.def(section, key);
      if (d.internal && !opts.internal) throw new ConfigError(`${d.label} can't be edited here`);
      if (this.isEnvLocked(section, key)) throw new ConfigError(`${d.label} is set by ${d.env} in the server environment; change it there`);
      if (raw === null || raw === undefined || raw === "") {
        delete next[key];
        continue;
      }
      const candidate = d.type === "number" && typeof raw === "string" ? Number(raw) : raw;
      const parsed = d.schema.safeParse(candidate);
      if (!parsed.success) throw new ConfigError(`${d.label}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      next[key] = parsed.data;
    }
    // A model picked for one provider means nothing for another: switching the provider clears it
    // unless this update sets it too (or it's also valid for the new provider).
    for (const d of SECTIONS[section] as FieldDef[]) {
      if (!d.choices || d.key in values || !(d.choices.key in values) || next[d.key] === undefined) continue;
      const list = d.choices.byValue[String(next[d.choices.key] ?? "")] ?? [];
      if (!list.some((o) => o.value === next[d.key])) delete next[d.key];
    }
    const prev = this.stored.get(section) ?? {};
    this.stored.set(section, next);
    try {
      this.checkSection(section);
    } catch (err) {
      this.stored.set(section, prev);
      throw err;
    }
    await this.store.save(storageKey(section), { credentials: next, status: Object.keys(next).length ? "connected" : "disconnected" });
    for (const l of this.listeners) await l(section);
  }

  /** Cross-field rules, checked on the resolved (env + dashboard) values. */
  private checkSection(section: Section) {
    if (section === "claude") {
      const c = this.get("claude");
      if (c.provider === "bedrock" && !c.awsRegion) throw new ConfigError("Amazon Bedrock needs an AWS region");
      if (OTHER.includes(c.provider) && !c.model) throw new ConfigError("Enter the model id to use with this provider");
      if (c.provider === "openai-compatible" && !c.baseUrl) throw new ConfigError("Enter the provider's base URL");
      if ((c.awsAccessKeyId === undefined) !== (c.awsSecretAccessKey === undefined)) {
        throw new ConfigError("Enter both the AWS access key ID and the secret access key (or neither)");
      }
    }
    if (section === "whatsapp") {
      const w = this.get("whatsapp");
      if (w.enabled === "on" && !w.ownerNumber) throw new ConfigError("Add your own number so Steward knows whose messages to answer");
    }
    if (section === "voice") {
      const v = this.get("voice");
      if (v.provider === "openai-compatible" && !v.baseUrl) throw new ConfigError("Enter your transcription server's URL");
    }
    if (section === "embeddings") {
      const e = this.get("embeddings");
      const p = EMBEDDING_PROVIDERS.find((x) => x.id === e.provider);
      if (p?.id === "openai-compatible" && !e.baseUrl) throw new ConfigError("Enter your embeddings server's URL");
      if (p?.id === "openai-compatible" && !e.model) throw new ConfigError("Enter the embedding model your server serves");
      if (p && e.model && !p.openModelList && !EMBEDDING_MODELS.some((m) => m.provider === p.id && m.id === e.model)) {
        throw new ConfigError(`${e.model} isn't a ${p.label} embedding model Steward knows; pick one from the list`);
      }
    }
    if (section === "firecrawl") {
      const f = this.get("firecrawl");
      if (/^https:\/\/api\.firecrawl\.dev\/?$/.test(f.baseUrl) && f.apiKey !== undefined && !f.apiKey.startsWith("fc-")) {
        throw new ConfigError("Firecrawl cloud keys start with fc-");
      }
    }
    if (section === "limits") {
      const l = this.get("limits");
      if (l.proactiveBudgetUsd > l.dailyBudgetUsd) throw new ConfigError("The background allowance can't exceed the daily cap");
    }
  }

  onChange(listener: Listener): void {
    this.listeners.push(listener);
  }
}
