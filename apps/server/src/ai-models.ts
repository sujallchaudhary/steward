/**
 * Semantic-memory embeddings and voice-note transcription: settings → clients, live status, and
 * the catalog routes the Connectors page uses (GET /api/models/embeddings-catalog, /voice-catalog).
 */
import {
  EMBEDDING_MODELS,
  EMBEDDING_PROVIDERS,
  EMBEDDING_STORE_DIMS,
  type EmbeddingProviderId,
  TRANSCRIPTION_MODELS,
  TRANSCRIPTION_PROVIDERS,
  type TranscriptionProviderId,
  embeddingProvider,
  transcriptionModel,
  PROACTIVE_ROUTES,
  transcriptionProvider,
} from "@steward/brain";
import { type DB, getProfile, indexMemory, indexProgress, localDate, localToDate, pendingIndexChars, recordUsage, spendSince } from "@steward/core";
import type { Hono } from "hono";
import { EMBEDDING_KEY_FIELD, type RuntimeConfig, VOICE_KEY_FIELD } from "./config.ts";
import { type BuiltEmbedder, type EmbedderConfig, type EmbeddingKeys, type EmbeddingUsage, autoProvider, createEmbedder } from "./integrations/embeddings.ts";
import { type KeySource, noKeySource } from "./integrations/key-source.ts";
import { type VoiceConfig, createTranscriber } from "./integrations/voice.ts";

/** Usage routes: indexing is background work (in PROACTIVE_ROUTES); searches count toward the daily cap only. */
export const EMBEDDINGS_ROUTE = "embeddings";
export const EMBEDDINGS_QUERY_ROUTE = "embeddings_query";

type Limits = { dailyBudgetUsd: number; proactiveBudgetUsd: number };

/** The `embeddings` section (plus the AI model's AWS settings) as createEmbedder input. */
export function embedderConfigFrom(config: RuntimeConfig): Omit<EmbedderConfig, "keySource" | "onUsage" | "fetch" | "bedrockInvoke"> {
  const e = config.get("embeddings");
  const c = config.get("claude");
  const own = e as unknown as Record<string, string | undefined>;
  const keys: EmbeddingKeys = Object.fromEntries(Object.entries(EMBEDDING_KEY_FIELD).map(([p, field]) => [p, own[field!]]));
  return {
    provider: e.provider,
    model: e.model,
    keys,
    baseUrl: e.baseUrl,
    pricePerMTokens: e.pricePerMTokens,
    claudeProvider: c.provider,
    aws: { region: e.awsRegion ?? c.awsRegion, profile: c.awsProfile, apiKey: c.bedrockApiKey, accessKeyId: c.awsAccessKeyId, secretAccessKey: c.awsSecretAccessKey },
  };
}

/** The `voice` section as createTranscriber input. */
export function voiceConfigFrom(config: RuntimeConfig): VoiceConfig {
  const v = config.get("voice");
  const own = v as unknown as Record<string, string | undefined>;
  return {
    provider: v.provider,
    apiKey: v.apiKey,
    keys: Object.fromEntries(Object.entries(VOICE_KEY_FIELD).map(([p, field]) => [p, own[field!]])),
    baseUrl: v.baseUrl,
    model: v.model,
    language: v.language,
    pricePerMinute: v.pricePerMinute,
  };
}

/** Records embedding spend in usage. */
export const embeddingUsageRecorder =
  (db: DB) =>
  (u: EmbeddingUsage): Promise<void> =>
    recordUsage(db, {
      route: u.purpose === "document" ? EMBEDDINGS_ROUTE : EMBEDDINGS_QUERY_ROUTE,
      model: u.model,
      inputTokens: u.tokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: u.costUsd,
    });

async function dayStart(db: DB, now: Date): Promise<Date> {
  const tz = (await getProfile(db)).timezone;
  return localToDate(localDate(now, tz), "00:00", tz);
}

export class EmbeddingBudgetError extends Error {}

/**
 * Background indexing with the budget rules of other background work: each batch is estimated
 * first and skipped when it would pass the background allowance or the daily cap. `run()` keeps
 * going until everything is indexed (after a model switch) and reports progress through `onProgress`.
 */
export function createSemanticIndexer(deps: { db: DB; embedder: () => BuiltEmbedder | null; limits: () => Limits; log?: { warn(o: object, m: string): void }; onProgress?: () => void; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  let running: Promise<number> | null = null;
  let lastError: string | undefined;
  let paused: "budget" | undefined;
  const BATCH = 64;

  async function batch(): Promise<number | "budget" | "off"> {
    const e = deps.embedder();
    if (!e) return "off";
    const est = ((await pendingIndexChars(deps.db, e.model, BATCH)) / 4 / 1e6) * e.pricePerMTokens;
    if (est > 0) {
      const { dailyBudgetUsd, proactiveBudgetUsd } = deps.limits();
      const since = await dayStart(deps.db, now());
      const [background, total] = await Promise.all([spendSince(deps.db, since, PROACTIVE_ROUTES), spendSince(deps.db, since)]);
      if (background + est > proactiveBudgetUsd || total + est > dailyBudgetUsd) return (paused = "budget");
    }
    paused = undefined;
    return indexMemory(deps.db, e, BATCH);
  }

  return {
    /** One budget-checked batch (the 10-minute job). */
    batch,
    /** Index until done, the budget pauses it, or `maxBatches`. Single-flight. */
    run(maxBatches = 200): Promise<number> {
      if (running) return running;
      running = (async () => {
        let total = 0;
        try {
          for (let i = 0; i < maxBatches; i++) {
            const n = await batch();
            if (typeof n !== "number") break;
            total += n;
            if (n) deps.onProgress?.();
            if (n < BATCH) break;
          }
          lastError = undefined;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          deps.log?.warn({ err: lastError }, "semantic memory indexing failed");
        } finally {
          running = null;
        }
        return total;
      })();
      return running;
    },
    /** Indexed / total for the current model, and whether a run is going. */
    async progress() {
      const e = deps.embedder();
      if (!e) return null;
      return { ...(await indexProgress(deps.db, e.model)), running: running !== null, paused, error: lastError };
    },
    /** Searches stop at the daily cap (callers fall back to keyword search). */
    async assertQueryBudget(): Promise<void> {
      const spent = await spendSince(deps.db, await dayStart(deps.db, now()));
      if (spent >= deps.limits().dailyBudgetUsd) throw new EmbeddingBudgetError("daily AI budget reached");
    },
  };
}
export type SemanticIndexer = ReturnType<typeof createSemanticIndexer>;

export interface EmbeddingsCurrent {
  provider: EmbeddingProviderId | "off";
  /** What the settings say ("auto" resolves to a provider). */
  setting: string;
  modelId?: string;
  /** Stored model id (provider:model:dims). */
  model?: string;
  label?: string;
  dims?: number;
  pricePerMTokens?: number;
  keyFrom?: "own" | "connection" | "none";
  ready: boolean;
  error?: string;
  progress?: { indexed: number; total: number; running: boolean; paused?: "budget"; error?: string };
}

/** Live description of semantic memory for the dashboard. */
export async function describeEmbeddings(deps: { db: DB; config: RuntimeConfig; keySource?: KeySource; indexer?: SemanticIndexer }): Promise<EmbeddingsCurrent> {
  const cfg = embedderConfigFrom(deps.config);
  const setting = cfg.provider;
  let e: BuiltEmbedder | null;
  try {
    e = createEmbedder({ ...cfg, keySource: deps.keySource ?? noKeySource });
  } catch (err) {
    const p = setting === "auto" ? autoProvider(cfg) : setting;
    return { provider: p as EmbeddingProviderId | "off", setting, ready: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!e) return { provider: "off", setting, ready: true };
  const auth = await e.auth();
  const needsKey = embeddingProvider(e.provider)?.needsKey ?? false;
  const error = needsKey && !auth.apiKey ? `Add a ${embeddingProvider(e.provider)?.label ?? e.provider} API key, or connect it as a model provider` : undefined;
  const progress = deps.indexer ? await deps.indexer.progress() : { ...(await indexProgress(deps.db, e.model)), running: false };
  return {
    provider: e.provider,
    setting,
    modelId: e.modelId,
    model: e.model,
    label: e.label,
    dims: e.dims,
    pricePerMTokens: e.pricePerMTokens,
    keyFrom: auth.keyFrom,
    ready: !error,
    error,
    ...(progress && { progress }),
  };
}

export interface VoiceCurrent {
  provider: TranscriptionProviderId | "off";
  modelId?: string;
  label?: string;
  pricePerMinute?: number;
  keyFrom?: "own" | "connection" | "none";
  ready: boolean;
  error?: string;
}

/** Live description of voice notes for the dashboard (builds the client; no audio is sent). */
export async function describeVoice(deps: { config: RuntimeConfig; keySource?: KeySource; env?: Record<string, string | undefined> }): Promise<VoiceCurrent> {
  const v = voiceConfigFrom(deps.config);
  if (v.provider === "off") return { provider: "off", ready: true };
  try {
    const t = await createTranscriber(v, { keySource: deps.keySource });
    // OpenAI's client also reads OPENAI_API_KEY from the server environment.
    const missing = v.provider === "openai" && t?.keyFrom === "none" && !(deps.env ?? process.env).OPENAI_API_KEY;
    return {
      provider: v.provider,
      modelId: t?.modelId,
      label: transcriptionModel(v.provider, t?.modelId ?? "")?.label ?? t?.modelId,
      pricePerMinute: t?.pricePerMinute,
      keyFrom: t?.keyFrom,
      ready: !missing,
      ...(missing && { error: "Add your OpenAI API key, or connect OpenAI as a model provider" }),
    };
  } catch (err) {
    const modelId = v.model || transcriptionProvider(v.provider)?.defaultModel;
    const info = transcriptionModel(v.provider, modelId ?? "");
    return { provider: v.provider, modelId, label: info?.label ?? modelId, pricePerMinute: v.pricePerMinute ?? info?.pricePerMinute, ready: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** GET /api/models/embeddings-catalog and /api/models/voice-catalog (mounted on the authenticated /api router). */
export function mountAiModelRoutes(api: Hono, deps: { db: DB; config?: RuntimeConfig; keySource?: KeySource; indexer?: SemanticIndexer }) {
  api.get("/models/embeddings-catalog", async (c) =>
    c.json({
      storeDims: EMBEDDING_STORE_DIMS,
      providers: EMBEDDING_PROVIDERS,
      models: EMBEDDING_MODELS,
      current: deps.config ? await describeEmbeddings({ db: deps.db, config: deps.config, keySource: deps.keySource, indexer: deps.indexer }) : null,
    }),
  );
  api.get("/models/voice-catalog", async (c) =>
    c.json({
      providers: TRANSCRIPTION_PROVIDERS,
      models: TRANSCRIPTION_MODELS,
      current: deps.config ? await describeVoice({ config: deps.config, keySource: deps.keySource }) : null,
    }),
  );
  /** Start re-indexing now (after a model switch it also starts by itself). */
  api.post("/models/embeddings/reindex", async (c) => {
    if (!deps.indexer) return c.json({ error: "indexing isn't available here" }, 503);
    void deps.indexer.run();
    return c.json({ started: true });
  });
}
