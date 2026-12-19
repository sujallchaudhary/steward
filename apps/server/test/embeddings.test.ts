import { EMBEDDING_MODELS, EMBEDDING_PROVIDERS, EMBEDDING_STORE_DIMS, PROACTIVE_ROUTES, TRANSCRIPTION_MODELS, TRANSCRIPTION_PROVIDERS } from "@steward/brain";
import { type DB, createNote, embeddings, llmUsage, recordUsage, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EMBEDDINGS_QUERY_ROUTE, EMBEDDINGS_ROUTE, createSemanticIndexer, describeEmbeddings, embedderConfigFrom, embeddingUsageRecorder } from "../src/ai-models.ts";
import { RuntimeConfig, SECTIONS } from "../src/config.ts";
import { type SystemControl, type SystemStatus, createHttpApp, createLoginLink } from "../src/http.ts";
import { type BedrockInvoke, type EmbedderConfig, type EmbeddingUsage, createEmbedder } from "../src/integrations/embeddings.ts";
import { type KeySource, resolveAuth } from "../src/integrations/key-source.ts";
import { IntegrationStore } from "../src/integrations/store.ts";

let db: DB;
let close: () => Promise<void>;
let store: IntegrationStore;
const SECRET = "s".repeat(40);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  store = new IntegrationStore(db, SECRET);
  await updateProfile(db, { timezone: "UTC" });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(llmUsage);
});

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** A fake provider API: records requests and answers with `size`-dim vectors in the provider's shape. */
function fakeApi(shape: "openai" | "voyage" | "gemini" | "cohere", size: number, opts: { tokens?: number } = {}) {
  const calls: Call[] = [];
  const vec = (i: number) => Array.from({ length: size }, (_, k) => (k === i % size ? 3 : 0) + 0.001);
  const fetch: typeof globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(url), headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), body });
    const n = shape === "gemini" ? (body.requests as unknown[]).length : shape === "cohere" ? (body.texts as unknown[]).length : (body.input as unknown[]).length;
    const vectors = Array.from({ length: n }, (_, i) => vec(i));
    const json =
      shape === "gemini"
        ? { embeddings: vectors.map((values) => ({ values })) }
        : shape === "cohere"
          ? { embeddings: { float: vectors }, meta: { billed_units: { input_tokens: opts.tokens ?? 7 } } }
          : { data: vectors.map((embedding, index) => ({ embedding, index })).reverse(), usage: opts.tokens === undefined ? undefined : { total_tokens: opts.tokens } };
    return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

const base = (over: Partial<EmbedderConfig>): EmbedderConfig => ({ provider: "off", claudeProvider: "anthropic", aws: {}, ...over });
const norm = (v: number[]) => Math.hypot(...v);

describe("embedding catalog", () => {
  it("every model has a provider, a price (0 only when local) and a sound size", () => {
    const seen = new Set<string>();
    for (const m of EMBEDDING_MODELS) {
      const p = EMBEDDING_PROVIDERS.find((x) => x.id === m.provider);
      expect(p, m.id).toBeDefined();
      expect(seen.has(`${m.provider}/${m.id}`), `duplicate ${m.id}`).toBe(false);
      seen.add(`${m.provider}/${m.id}`);
      expect(m.pricePerMTokens).toBeGreaterThanOrEqual(0);
      if (m.pricePerMTokens === 0) expect(["ollama", "openai-compatible"]).toContain(m.provider);
      else expect(m.pricePerMTokens).toBeLessThan(1);
      if (m.dimsVia === "native") expect(m.dims).toBe(m.nativeDims);
      else {
        expect(m.dims).toBe(EMBEDDING_STORE_DIMS);
        expect(m.nativeDims).toBeGreaterThanOrEqual(EMBEDDING_STORE_DIMS);
      }
      expect(m.maxInputTokens).toBeGreaterThan(0);
    }
    for (const p of EMBEDDING_PROVIDERS) {
      if (p.defaultModel) expect(EMBEDDING_MODELS.some((m) => m.provider === p.id && m.id === p.defaultModel), p.id).toBe(true);
      if (!p.openModelList) expect(EMBEDDING_MODELS.some((m) => m.provider === p.id)).toBe(true);
    }
  });

  it("every transcription model is priced (0 only for your own server) and each provider's default exists", () => {
    for (const m of TRANSCRIPTION_MODELS) {
      expect(TRANSCRIPTION_PROVIDERS.some((p) => p.id === m.provider)).toBe(true);
      if (m.provider === "openai-compatible") expect(m.pricePerMinute).toBe(0);
      else expect(m.pricePerMinute).toBeGreaterThan(0);
      expect(m.pricePerMinute).toBeLessThan(0.05);
    }
    for (const p of TRANSCRIPTION_PROVIDERS) expect(TRANSCRIPTION_MODELS.some((m) => m.provider === p.id && m.id === p.defaultModel), p.id).toBe(true);
  });

  it("the settings offer every catalog provider and its models", () => {
    const emb = SECTIONS.embeddings;
    const provider = emb.find((f) => f.key === "provider")!;
    for (const p of EMBEDDING_PROVIDERS) expect(provider.options?.some((o) => o.value === p.id)).toBe(true);
    const model = emb.find((f) => f.key === "model")!;
    expect(model.choices?.byValue.openai?.map((o) => o.value)).toContain("text-embedding-3-small");
    expect(model.choices?.byValue.openai?.find((o) => o.value === "text-embedding-3-small")?.label).toMatch(/\$0\.02\/1M tokens · 512 dims/);
    const voice = SECTIONS.voice.find((f) => f.key === "model")!;
    expect(voice.choices?.byValue.deepgram?.map((o) => o.value)).toEqual(["nova-3"]);
  });
});

describe("embedders per provider", () => {
  it("OpenAI: Bearer key, dimensions 512, vectors in input order, reported tokens priced from the catalog", async () => {
    const api = fakeApi("openai", 512, { tokens: 1000 });
    const usage: EmbeddingUsage[] = [];
    const e = createEmbedder(base({ provider: "openai", keys: { openai: "sk-own" }, fetch: api.fetch, onUsage: (u) => void usage.push(u) }))!;
    expect(e.model).toBe("openai:text-embedding-3-small:512");
    const [a, b] = await e.embed(["first", "second"], "document");
    expect(api.calls[0]).toMatchObject({ url: "https://api.openai.com/v1/embeddings", headers: { authorization: "Bearer sk-own" }, body: { model: "text-embedding-3-small", dimensions: 512, input: ["first", "second"] } });
    expect(a!.indexOf(Math.max(...a!))).toBe(0);
    expect(b!.indexOf(Math.max(...b!))).toBe(1);
    expect(usage).toEqual([{ model: "text-embedding-3-small", purpose: "document", tokens: 1000, costUsd: 0.00002 }]);
  });

  it("Voyage keeps the original default model id, so existing vectors stay valid", async () => {
    const api = fakeApi("voyage", 512);
    const e = createEmbedder(base({ provider: "voyage", keys: { voyage: "pa-key" }, fetch: api.fetch }))!;
    expect(e.model).toBe("voyage:voyage-3.5-lite:512");
    await e.embed(["q"], "query");
    expect(api.calls[0]).toMatchObject({ url: "https://api.voyageai.com/v1/embeddings", headers: { authorization: "Bearer pa-key" }, body: { model: "voyage-3.5-lite", input_type: "query", output_dimension: 512 } });
    // "auto" still means Voyage when its key is set (and off without one).
    expect(createEmbedder(base({ provider: "auto", keys: { voyage: "pa-key" } }))?.model).toBe("voyage:voyage-3.5-lite:512");
    expect(createEmbedder(base({ provider: "auto" }))).toBeNull();
  });

  it("Gemini: batchEmbedContents with outputDimensionality and task type, vectors normalised here", async () => {
    const api = fakeApi("gemini", 512);
    const e = createEmbedder(base({ provider: "google", keys: { google: "AIza-own" }, fetch: api.fetch }))!;
    const [v] = await e.embed(["what did I decide about postgres"], "query");
    const call = api.calls[0]!;
    expect(call.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents");
    expect(call.headers["x-goog-api-key"]).toBe("AIza-own");
    expect((call.body.requests as Array<Record<string, unknown>>)[0]).toMatchObject({ model: "models/gemini-embedding-001", taskType: "RETRIEVAL_QUERY", outputDimensionality: 512 });
    expect(norm(v!)).toBeCloseTo(1, 6);
    // gemini-embedding-2 has no task types: the text prefix carries the task.
    const api2 = fakeApi("gemini", 512);
    await createEmbedder(base({ provider: "google", model: "gemini-embedding-2", keys: { google: "k" }, fetch: api2.fetch }))!.embed(["hello"], "query");
    const r = (api2.calls[0]!.body.requests as Array<{ taskType?: string; content: { parts: Array<{ text: string }> } }>)[0]!;
    expect(r.taskType).toBeUndefined();
    expect(r.content.parts[0]!.text).toBe("task: search result | query: hello");
  });

  it("Mistral: codestral-embed asks for 512 via output_dimension; mistral-embed keeps its fixed 1024", async () => {
    const api = fakeApi("openai", 512);
    await createEmbedder(base({ provider: "mistral", keys: { mistral: "m" }, fetch: api.fetch }))!.embed(["x"], "document");
    expect(api.calls[0]).toMatchObject({ url: "https://api.mistral.ai/v1/embeddings", body: { model: "codestral-embed", output_dimension: 512 } });
    const wide = fakeApi("openai", 1024);
    const e = createEmbedder(base({ provider: "mistral", model: "mistral-embed", keys: { mistral: "m" }, fetch: wide.fetch }))!;
    expect(e).toMatchObject({ model: "mistral:mistral-embed:1024", dims: 1024 });
    const [v] = await e.embed(["x"], "document");
    expect(v).toHaveLength(1024);
    expect(wide.calls[0]!.body).not.toHaveProperty("output_dimension");
  });

  it("Cohere: v2 embed with input_type and output_dimension; billed tokens are used", async () => {
    const api = fakeApi("cohere", 512, { tokens: 50 });
    const usage: EmbeddingUsage[] = [];
    await createEmbedder(base({ provider: "cohere", keys: { cohere: "co" }, fetch: api.fetch, onUsage: (u) => void usage.push(u) }))!.embed(["find it"], "query");
    expect(api.calls[0]).toMatchObject({ url: "https://api.cohere.com/v2/embed", headers: { authorization: "Bearer co" }, body: { model: "embed-v4.0", input_type: "search_query", output_dimension: 512, embedding_types: ["float"] } });
    expect(usage[0]?.tokens).toBe(50);
  });

  it("Jina and Fireworks: task types and model prefixes", async () => {
    const jina = fakeApi("openai", 512);
    await createEmbedder(base({ provider: "jina", keys: { jina: "j" }, fetch: jina.fetch }))!.embed(["q"], "query");
    expect(jina.calls[0]).toMatchObject({ url: "https://api.jina.ai/v1/embeddings", body: { task: "retrieval.query", dimensions: 512 } });
    const fw = fakeApi("openai", 512);
    await createEmbedder(base({ provider: "fireworks", keys: { fireworks: "fw" }, fetch: fw.fetch }))!.embed(["notes"], "document");
    expect(fw.calls[0]).toMatchObject({ url: "https://api.fireworks.ai/inference/v1/embeddings", body: { model: "nomic-ai/nomic-embed-text-v1.5", input: ["search_document: notes"], dimensions: 512 } });
  });

  it("Ollama: your server, no key, Matryoshka models truncated to 512 and re-normalised; free", async () => {
    const api = fakeApi("openai", 768);
    const usage: EmbeddingUsage[] = [];
    const e = createEmbedder(base({ provider: "ollama", baseUrl: "http://host.docker.internal:11434/v1/", fetch: api.fetch, onUsage: (u) => void usage.push(u) }))!;
    expect(e.model).toBe("ollama:nomic-embed-text:512");
    const [v] = await e.embed(["hello"], "query");
    expect(api.calls[0]!.url).toBe("http://host.docker.internal:11434/v1/embeddings");
    expect(api.calls[0]!.headers.authorization).toBeUndefined();
    expect(api.calls[0]!.body).toMatchObject({ input: ["search_query: hello"], dimensions: 512 });
    expect(v).toHaveLength(512);
    expect(norm(v!)).toBeCloseTo(1, 6);
    expect(usage[0]?.costUsd).toBe(0);
    // A fixed-size local model keeps its own size.
    expect(createEmbedder(base({ provider: "ollama", model: "bge-m3", baseUrl: "http://localhost:11434/v1" }))?.model).toBe("ollama:bge-m3:1024");
  });

  it("your own OpenAI-compatible server: any model id and any size", async () => {
    const api = fakeApi("openai", 384);
    const e = createEmbedder(base({ provider: "openai-compatible", model: "BAAI/bge-small", baseUrl: "http://tei:8080/v1", keys: { "openai-compatible": "tok" }, fetch: api.fetch }))!;
    expect(e.model).toBe("openai-compatible:BAAI/bge-small");
    expect(e.dims).toBeUndefined();
    expect(await e.embed(["x"], "document")).toEqual([expect.any(Array)]);
    expect(api.calls[0]!.headers.authorization).toBe("Bearer tok");
    expect(api.calls[0]!.body).not.toHaveProperty("dimensions");
  });

  it("Bedrock: Titan v2 (the original 'auto' on Bedrock) and Cohere on Bedrock", async () => {
    const calls: Array<{ modelId: string; body: Record<string, unknown> }> = [];
    const invoke: BedrockInvoke = async (modelId, body) => {
      calls.push({ modelId, body: body as Record<string, unknown> });
      const b = body as { texts?: string[] };
      return b.texts ? { embeddings: { float: b.texts.map(() => new Array(512).fill(0.04)) } } : { embedding: new Array(512).fill(0.04), inputTextTokenCount: 3 };
    };
    const titan = createEmbedder(base({ provider: "auto", claudeProvider: "bedrock", aws: { region: "us-east-1" }, bedrockInvoke: invoke }))!;
    expect(titan.model).toBe("bedrock:amazon.titan-embed-text-v2:0:512");
    await titan.embed(["a", "b"], "document");
    expect(calls[0]).toEqual({ modelId: "amazon.titan-embed-text-v2:0", body: { inputText: "a", dimensions: 512, normalize: true } });
    const cohere = createEmbedder(base({ provider: "bedrock", model: "cohere.embed-v4:0", aws: { region: "eu-west-1" }, bedrockInvoke: invoke }))!;
    await cohere.embed(["c"], "query");
    expect(calls.at(-1)).toEqual({ modelId: "cohere.embed-v4:0", body: { texts: ["c"], input_type: "search_query", embedding_types: ["float"], output_dimension: 512 } });
    expect(() => createEmbedder(base({ provider: "bedrock" }))).toThrow(/AWS region/);
  });

  it("refuses unknown models for providers with a fixed list, and needs a URL for local servers", () => {
    expect(() => createEmbedder(base({ provider: "openai", model: "text-embedding-9" }))).toThrow(/isn't a OpenAI embedding model/);
    expect(() => createEmbedder(base({ provider: "openai-compatible", model: "x" }))).toThrow(/server URL/);
  });
});

describe("key reuse (KeySource)", () => {
  const connections: KeySource = async (p) => (p === "openai" ? { apiKey: "sk-from-connection" } : null);

  it("own key first, then the model connection's key, then nothing", async () => {
    expect(await resolveAuth("openai", { apiKey: "sk-own" }, connections)).toEqual({ apiKey: "sk-own", baseUrl: undefined, keyFrom: "own" });
    expect(await resolveAuth("openai", {}, connections)).toEqual({ apiKey: "sk-from-connection", baseUrl: undefined, keyFrom: "connection" });
    expect(await resolveAuth("cohere", {}, connections)).toEqual({ baseUrl: undefined, keyFrom: "none" });
    const broken: KeySource = async () => {
      throw new Error("store down");
    };
    expect((await resolveAuth("openai", {}, broken)).keyFrom).toBe("none");
  });

  it("an embedder with no key of its own uses the connection's key; without either it explains", async () => {
    const api = fakeApi("openai", 512);
    const e = createEmbedder(base({ provider: "openai", keySource: connections, fetch: api.fetch }))!;
    await e.embed(["x"], "document");
    expect(api.calls[0]!.headers.authorization).toBe("Bearer sk-from-connection");
    expect((await e.auth()).keyFrom).toBe("connection");
    const own = createEmbedder(base({ provider: "openai", keys: { openai: "sk-own" }, keySource: connections, fetch: api.fetch }))!;
    await own.embed(["x"], "document");
    expect(api.calls[1]!.headers.authorization).toBe("Bearer sk-own");
    await expect(createEmbedder(base({ provider: "cohere", keySource: connections, fetch: api.fetch }))!.embed(["x"], "document")).rejects.toThrow(/Add a Cohere API key/);
  });
});

describe("settings, indexing and cost", () => {
  it("existing settings keep working: env EMBEDDINGS_PROVIDER / VOYAGE_API_KEY and saved Voyage keys", async () => {
    const env = await RuntimeConfig.load(store, { EMBEDDINGS_PROVIDER: "voyage", VOYAGE_API_KEY: "pa-env" });
    expect(createEmbedder(embedderConfigFrom(env))?.model).toBe("voyage:voyage-3.5-lite:512");
    expect(embedderConfigFrom(env).keys?.voyage).toBe("pa-env");
    const cfg = await RuntimeConfig.load(store, {});
    await cfg.update("embeddings", { voyageApiKey: "pa-saved" });
    expect(createEmbedder(embedderConfigFrom(cfg))?.model).toBe("voyage:voyage-3.5-lite:512"); // auto + key = Voyage
    await cfg.update("embeddings", { voyageApiKey: null });
  });

  it("switching provider drops a model chosen for the old one; unknown models are refused", async () => {
    const cfg = await RuntimeConfig.load(store, {});
    await cfg.update("embeddings", { provider: "openai", model: "text-embedding-3-large" });
    expect(cfg.get("embeddings").model).toBe("text-embedding-3-large");
    await cfg.update("embeddings", { provider: "google" });
    expect(cfg.get("embeddings")).toMatchObject({ provider: "google", model: undefined });
    await expect(cfg.update("embeddings", { model: "text-embedding-3-large" })).rejects.toThrow(/isn't a Google Gemini embedding model/);
    await expect(cfg.update("embeddings", { provider: "openai-compatible" })).rejects.toThrow(/server's URL/);
    await cfg.update("embeddings", { provider: "auto", model: null });
  });

  it("re-indexes everything for a new model in batches, records cost, and pauses at the background allowance", async () => {
    for (let i = 0; i < 70; i++) await createNote(db, { kind: "idea", title: `Idea number ${i}`, body: "something worth finding later by meaning" });
    let limits = { dailyBudgetUsd: 2, proactiveBudgetUsd: 0.5 };
    const api = fakeApi("openai", 512, { tokens: 100_000 });
    const e = createEmbedder(base({ provider: "openai", keys: { openai: "k" }, fetch: api.fetch, onUsage: embeddingUsageRecorder(db) }))!;
    let progressEvents = 0;
    const indexer = createSemanticIndexer({ db, embedder: () => e, limits: () => limits, log: pino({ level: "silent" }), onProgress: () => progressEvents++ });
    expect(await indexer.progress()).toMatchObject({ indexed: 0, total: 70, running: false });
    expect(await indexer.run()).toBe(70);
    expect(progressEvents).toBe(2); // 64 + 6
    expect(await indexer.progress()).toMatchObject({ indexed: 70, total: 70 });
    const usage = await db.select().from(llmUsage);
    expect(usage.map((u) => u.route)).toEqual([EMBEDDINGS_ROUTE, EMBEDDINGS_ROUTE]);
    expect(usage[0]!.costUsd).toBeCloseTo(0.002, 9); // 100k tokens × $0.02/1M
    expect(PROACTIVE_ROUTES).toContain(EMBEDDINGS_ROUTE);

    // A different model with the background allowance spent: nothing is sent.
    await recordUsage(db, { route: "observer", model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5 });
    const big = createEmbedder(base({ provider: "openai", model: "text-embedding-3-large", keys: { openai: "k" }, fetch: api.fetch }))!;
    const paused = createSemanticIndexer({ db, embedder: () => big, limits: () => limits });
    const before = api.calls.length;
    expect(await paused.batch()).toBe("budget");
    expect(api.calls.length).toBe(before);
    expect(await paused.progress()).toMatchObject({ indexed: 0, paused: "budget" });

    // Searches stop at the daily cap (callers then use keyword search).
    limits = { dailyBudgetUsd: 0.5, proactiveBudgetUsd: 0.5 };
    await expect(paused.assertQueryBudget()).rejects.toThrow(/budget/);
    await embeddingUsageRecorder(db)({ model: "m", purpose: "query", tokens: 5, costUsd: 0 });
    expect((await db.select().from(llmUsage)).some((u) => u.route === EMBEDDINGS_QUERY_ROUTE)).toBe(true);
    await db.delete(embeddings);
  });
});

describe("catalog routes", () => {
  it("GET /api/models/embeddings-catalog and /voice-catalog: catalog, current choice, key source and progress", async () => {
    const URL = "https://steward.example.com";
    const cfg = await RuntimeConfig.load(store, {});
    await cfg.update("embeddings", { provider: "openai", model: "text-embedding-3-small" });
    await cfg.update("voice", { provider: "deepgram" });
    const live: SystemStatus = { claude: { label: "Claude API", ready: true, research: true }, embeddings: { model: null }, telegram: { state: "off", chatLinked: false, chatLockedByEnv: false } };
    const app = createHttpApp({
      db,
      env: { APP_SECRET: SECRET, PUBLIC_URL: URL },
      config: cfg,
      system: { status: () => live } as unknown as SystemControl,
      store,
      google: { clientId: "", clientSecret: "", publicUrl: URL },
      log: pino({ level: "silent" }),
      keySource: async (p) => (p === "openai" || p === "deepgram" ? { apiKey: `${p}-conn` } : null),
    });
    const cookie = ((await app.request((await createLoginLink(db, URL)).replace(URL, ""))).headers.get("set-cookie") ?? "").split(";")[0]!;
    const emb = (await (await app.request("/api/models/embeddings-catalog", { headers: { cookie } })).json()) as {
      storeDims: number;
      providers: unknown[];
      models: Array<{ id: string }>;
      current: Awaited<ReturnType<typeof describeEmbeddings>>;
    };
    expect(emb.storeDims).toBe(512);
    expect(emb.providers.length).toBe(EMBEDDING_PROVIDERS.length);
    expect(emb.current).toMatchObject({ provider: "openai", modelId: "text-embedding-3-small", model: "openai:text-embedding-3-small:512", keyFrom: "connection", ready: true, pricePerMTokens: 0.02 });
    expect(emb.current.progress).toMatchObject({ indexed: 0 });
    expect(emb.current.progress!.total).toBeGreaterThan(0);
    const voice = (await (await app.request("/api/models/voice-catalog", { headers: { cookie } })).json()) as { models: unknown[]; current: Record<string, unknown> };
    expect(voice.models.length).toBe(TRANSCRIPTION_MODELS.length);
    expect(voice.current).toMatchObject({ provider: "deepgram", modelId: "nova-3", keyFrom: "connection", ready: true, pricePerMinute: 0.0043 });
    // The Connectors list says the voice key comes from the connection.
    const list = (await (await app.request("/api/connectors", { headers: { cookie } })).json()) as Array<{ id: string; status: string; detail: string }>;
    expect(list.find((c) => c.id === "voice")).toMatchObject({ status: "connected", detail: expect.stringMatching(/Deepgram \(nova-3\), using your Deepgram connection's key/) });
    await cfg.update("embeddings", { provider: "auto", model: null });
    await cfg.update("voice", { provider: "off" });
  });
});
