import { type DB, integrations, modelConnections, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { catalogPrice, providerOf } from "@steward/brain";
import pino from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeConfig } from "../src/config.ts";
import { decryptJson } from "../src/crypto.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { ModelsError, ModelsManager, connectionKeyFor } from "../src/model-connections.ts";

let db: DB;
let close: () => Promise<void>;
let store: IntegrationStore;
const SECRET = "m".repeat(40);
const GROQ_KEY = "gsk_abcdefghijklmnopqrstuvwxyz012345";
const ANT_KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  store = new IntegrationStore(db, SECRET);
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(modelConnections);
  await db.delete(integrations);
});
afterEach(() => vi.unstubAllGlobals());

// ---------- a fake internet: provider model lists and chat completions ----------
type Handler = (url: string, init: RequestInit | undefined, body: Record<string, unknown> | null) => Response | undefined;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const completion = (model: string) =>
  json(200, { id: "c1", object: "chat.completion", created: 1, model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } });

function fakeNet(...handlers: Handler[]) {
  const calls: Array<{ url: string; auth: string | null; model?: string }> = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get("authorization") ?? headers.get("x-api-key"), model: body?.model as string | undefined });
    for (const h of handlers) {
      const r = h(url, init, body);
      if (r) return r;
    }
    return json(404, { error: { message: `no route for ${url}` } });
  });
  vi.stubGlobal("fetch", fn);
  return { fetch: fn as unknown as (url: string, init?: RequestInit) => Promise<Response>, calls };
}

const groqModels: Handler = (url, init) => {
  if (url !== "https://api.groq.com/openai/v1/models") return;
  const auth = new Headers(init?.headers).get("authorization");
  if (auth !== `Bearer ${GROQ_KEY}`) return json(401, { error: { message: "Invalid API Key", type: "invalid_request_error" } });
  return json(200, { object: "list", data: [{ id: "openai/gpt-oss-20b" }, { id: "whisper-large-v3" }, { id: "openai/gpt-oss-120b" }, { id: "brand-new-model" }] });
};
const groqChat =
  (byModel: Record<string, (model: string) => Response>): Handler =>
  (url, _init, body) => {
    if (url !== "https://api.groq.com/openai/v1/chat/completions") return;
    const model = String(body?.model);
    return (byModel[model] ?? completion)(model);
  };

async function manager(env: Record<string, string> = {}, net = fakeNet(groqModels, groqChat({}))) {
  const config = await RuntimeConfig.load(store, env);
  const changes: number[] = [];
  const m = await ModelsManager.load({ db, secret: SECRET, config, store, env, fetch: net.fetch, onChange: () => changes.push(1), checkTimeoutMs: 2_000 });
  return { m, config, net, changes };
}

describe("model connections: create, reload, select, delete", () => {
  it("connects a key, lists the account's models with catalog prices, and never returns the key", async () => {
    const { m, net } = await manager();
    const c = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    expect(c).toMatchObject({ provider: "groq", label: "Groq", status: "ok", modelsSource: "account", hasKey: true, lockedByEnv: false, fields: {} });
    expect(JSON.stringify(c)).not.toContain(GROQ_KEY);
    // Recommended first, specialist models dropped, unknown models listed without a price.
    expect(c.models.map((x) => x.id)).toEqual(["openai/gpt-oss-120b", "openai/gpt-oss-20b", "brand-new-model"]);
    expect(c.models[0]).toMatchObject({ recommended: "main", price: catalogPrice("groq", "openai/gpt-oss-120b") });
    expect(c.models[2]).toMatchObject({ name: "brand-new-model", price: null });
    expect(net.calls[0]).toMatchObject({ url: "https://api.groq.com/openai/v1/models", auth: `Bearer ${GROQ_KEY}` });
    // Stored encrypted.
    const [row] = await db.select().from(modelConnections);
    expect(row!.fieldsEnc).not.toContain(GROQ_KEY);
    expect(decryptJson<Record<string, string>>(SECRET, row!.fieldsEnc!)).toEqual({ apiKey: GROQ_KEY });
    expect(m.view().connections.map((x) => x.id)).toEqual([c.id]);
  });

  it("refuses a key that belongs to another provider, and a key the provider rejects, without saving", async () => {
    const { m } = await manager();
    const wrong = await m.create({ provider: "openai", fields: { apiKey: ANT_KEY } }).catch((e: unknown) => e);
    expect(wrong).toBeInstanceOf(ModelsError);
    expect(wrong).toMatchObject({ status: 422, extra: { suggestedProvider: "anthropic" } });
    const rejected = await m.create({ provider: "groq", fields: { apiKey: "gsk_wrongwrongwrongwrongwrong1234" } }).catch((e: unknown) => e as ModelsError);
    expect(rejected).toMatchObject({ status: 422, message: "Groq said: 401 Invalid API Key. Reconnect: add the key again." });
    await expect(m.create({ provider: "azure", fields: { apiKey: "abc12345678" } })).rejects.toThrow(/Endpoint is required/);
    expect(await db.select().from(modelConnections)).toHaveLength(0);
  });

  it("catalog-only providers save the key and use the bundled list; edits keep an empty secret", async () => {
    const { m } = await manager();
    const c = await m.create({ provider: "vercel", fields: { apiKey: "vck_abcdefghijklmnop" } });
    expect(c).toMatchObject({ status: "unchecked", modelsSource: "catalog" });
    expect(c.models[0]).toMatchObject({ id: "anthropic/claude-opus-5.5", recommended: "main" });
    const renamed = await m.update(c.id, { label: "Vercel (work)", fields: { apiKey: "" } });
    expect(renamed.label).toBe("Vercel (work)");
    expect(m.fieldsFor("vercel")).toEqual({ apiKey: "vck_abcdefghijklmnop" });
  });

  it("a failed reload keeps the saved list and says why", async () => {
    let broken = false;
    const net = fakeNet((url, init) => (broken && url.endsWith("/models") ? json(503, { error: { message: "upstream unavailable" } }) : groqModels(url, init, null)), groqChat({}));
    const { m } = await manager({}, net);
    const c = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    broken = true;
    await expect(m.reload(c.id)).rejects.toMatchObject({ status: 422, message: "Groq said: 503 upstream unavailable" });
    expect(m.view().connections[0]!.models).toHaveLength(3);
    broken = false;
    expect((await m.reload(c.id)).models).toHaveLength(3);
  });

  it("selects a model, checks it with one tiny request, and builds the client from the selection", async () => {
    const { m, net, changes } = await manager();
    const c = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    const r = await m.select({ connectionId: c.id, model: "openai/gpt-oss-120b" });
    expect(r).toEqual({ ok: true, selection: { connectionId: c.id, model: "openai/gpt-oss-120b", fastModel: "openai/gpt-oss-20b" } });
    expect(net.calls.filter((x) => x.url.endsWith("/chat/completions")).map((x) => x.model)).toEqual(["openai/gpt-oss-120b"]);
    expect(m.view().connections[0]).toMatchObject({ status: "ok" });
    expect(changes.length).toBeGreaterThan(0);
    const active = m.buildActive();
    expect(active.error).toBeUndefined();
    expect(providerOf(active.client).kind).toBe("groq");
    expect(active.client.ai!.modelIds).toEqual({ main: "openai/gpt-oss-120b", fast: "openai/gpt-oss-20b" });
    expect(active.client.ai!.prices.main).toEqual(catalogPrice("groq", "openai/gpt-oss-120b"));
    expect(m.ready()).toBe(true);
    await expect(m.select({ connectionId: c.id, model: "not-listed" })).rejects.toMatchObject({ status: 422 });
  });

  it("deleting: the selected connection is protected while others exist; the only one clears the selection", async () => {
    const { m } = await manager();
    const a = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    const b = await m.create({ provider: "vercel", fields: { apiKey: "vck_abcdefghijklmnop" } });
    await m.select({ connectionId: a.id, model: "openai/gpt-oss-120b" });
    await expect(m.remove(a.id)).rejects.toMatchObject({ status: 409 });
    await m.remove(b.id);
    expect(m.view().connections.map((x) => x.id)).toEqual([a.id]);
    await m.remove(a.id);
    expect(m.view()).toMatchObject({ connections: [], selection: null });
    // Soft delete: rows stay, flagged.
    const rows = await db.select().from(modelConnections);
    expect(rows.every((r) => r.removedAt !== null)).toBe(true);
    expect(m.buildActive().error).toMatch(/Connect an AI model/);
  });
});

describe("Claude API connections", () => {
  it("lists models from /v1/models and checks through the Claude SDK; an overloaded model falls back to Haiku", async () => {
    const net = fakeNet((url, init, body) => {
      if (url.startsWith("https://api.anthropic.com/v1/models")) {
        if (new Headers(init?.headers).get("x-api-key") !== ANT_KEY) return json(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
        return json(200, { data: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }, { id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5" }, { id: "claude-next", display_name: "Claude Next" }] });
      }
      if (url.startsWith("https://api.anthropic.com/v1/messages")) {
        if (body?.model === "claude-next") return json(403, { type: "error", error: { type: "permission_error", message: "Your organization does not have access to this model" } });
        return json(200, { id: "m1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], model: body?.model, stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } });
      }
    });
    const { m } = await manager({}, net);
    await expect(m.create({ provider: "anthropic", fields: { apiKey: "sk-ant-api03-wrongwrongwrongwrongwrong" } })).rejects.toMatchObject({ message: "Anthropic (Claude) said: 401 invalid x-api-key. Reconnect: add the key again." });
    const c = await m.create({ provider: "anthropic", fields: { apiKey: ANT_KEY } });
    expect(c.models.map((x) => x.id)).toEqual(["claude-opus-5-5", "claude-haiku-5-5", "claude-next"]);
    expect(c.models[0]).toMatchObject({ recommended: "main", price: { input: 4, output: 20 } });
    expect(await m.select({ connectionId: c.id, model: "claude-opus-5-5" })).toMatchObject({ ok: true, selection: { model: "claude-opus-5-5", fastModel: "claude-haiku-5-5" } });
    const r = await m.select({ connectionId: c.id, model: "claude-next", fastModel: "claude-next" });
    expect(r).toMatchObject({ ok: false, error: "Anthropic (Claude) said: 403 Your organization does not have access to this model", fallback: { model: "claude-haiku-5-5", name: "Claude Haiku 5.5" } });
  });
});

describe("the check: fallback, busy and rejected keys", () => {
  it("offers the connection's smaller model when the selected one fails, with the provider's reason", async () => {
    const net = fakeNet(groqModels, groqChat({ "openai/gpt-oss-120b": () => json(404, { error: { message: "The model `openai/gpt-oss-120b` does not exist or you do not have access to it." } }) }));
    const { m } = await manager({}, net);
    const c = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    const r = await m.select({ connectionId: c.id, model: "openai/gpt-oss-120b" });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("Groq said: 404 The model `openai/gpt-oss-120b` does not exist or you do not have access to it.");
    expect(r.fallback).toEqual({ model: "openai/gpt-oss-20b", name: "GPT OSS 20B" });
    expect(m.view().connections[0]).toMatchObject({ status: "error", error: r.error });
    expect(m.buildActive().error).toBe(r.error);
    expect(m.ready()).toBe(false);
  });

  it("no fallback when the smaller model fails too (e.g. no credit)", async () => {
    const noCredit = () => json(402, { error: { message: "Your credit balance is too low" } });
    const net = fakeNet(groqModels, groqChat({ "openai/gpt-oss-120b": noCredit, "openai/gpt-oss-20b": noCredit }));
    const { m } = await manager({}, net);
    const c = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    const r = await m.select({ connectionId: c.id, model: "openai/gpt-oss-120b" });
    expect(r).toMatchObject({ ok: false, error: "Groq said: 402 Your credit balance is too low" });
    expect(r.fallback).toBeUndefined();
  });

  it("a 429 rate limit is not a failure; a 429 for a used-up quota is", async () => {
    let reply = () => json(429, { error: { message: "Rate limit reached for model in organization on tokens per minute (TPM). Please try again in 2s." } });
    const net = fakeNet(groqModels, (url, init, body) => (url.endsWith("/chat/completions") && body?.model === "openai/gpt-oss-120b" ? reply() : groqChat({})(url, init, body)));
    const { m } = await manager({}, net);
    const c = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    expect(await m.select({ connectionId: c.id, model: "openai/gpt-oss-120b" })).toMatchObject({ ok: true });
    expect(m.view().connections[0]!.status).toBe("ok");
    reply = () => json(429, { error: { message: "You exceeded your current quota, please check your plan and billing details." } });
    const r = await m.check();
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("429 You exceeded your current quota") });
    expect(r.fallback).toEqual({ model: "openai/gpt-oss-20b", name: "GPT OSS 20B" });
  });

  it("401 marks the connection as needing a reconnect and skips the fallback; the key never appears in the error", async () => {
    let ok = true;
    const net = fakeNet(groqModels, (url) => (url.endsWith("/chat/completions") ? (ok ? completion("x") : json(401, { error: { message: `Invalid API Key ${GROQ_KEY}` } })) : undefined));
    const { m } = await manager({}, net);
    const c = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    await m.select({ connectionId: c.id, model: "openai/gpt-oss-120b" });
    ok = false;
    const before = net.calls.length;
    const r = await m.check();
    expect(r.error).toBe("Groq said: 401 Invalid API Key [redacted]. Reconnect: add the key again.");
    expect(r.fallback).toBeUndefined();
    expect(net.calls.length - before).toBe(1);
    expect(m.view().connections[0]).toMatchObject({ status: "error" });
  });
});

describe("boot migration from the old claude section, and env connections", () => {
  it("a Claude API key + chat model become one connection and the same selection (idempotent)", async () => {
    const config = await RuntimeConfig.load(store, {});
    await config.update("claude", { anthropicApiKey: ANT_KEY });
    await config.update("chat", { model: "claude-sonnet-5-5" });
    const env = {};
    const m = await ModelsManager.load({ db, secret: SECRET, config, store, env });
    const v = m.view();
    expect(v.connections).toHaveLength(1);
    expect(v.connections[0]).toMatchObject({ provider: "anthropic", label: "Anthropic (Claude)", hasKey: true, status: "unchecked", modelsSource: "catalog" });
    expect(v.selection).toEqual({ connectionId: v.connections[0]!.id, model: "claude-sonnet-5-5", fastModel: "claude-haiku-5-5" });
    const active = m.buildActive();
    expect(providerOf(active.client)).toMatchObject({ kind: "anthropic", webSearch: true, extendedCache: true });
    expect(active.client.claudeModels).toEqual({ main: "claude-sonnet-5-5", fast: "claude-haiku-5-5" });
    expect(m.chatModel()).toBe("claude-sonnet-5-5");
    // Again: nothing new.
    const again = await ModelsManager.load({ db, secret: SECRET, config, store, env });
    expect(again.view().connections).toHaveLength(1);
    expect(again.view().selection).toEqual(v.selection);
    // set_chat_model writes the selection.
    await again.setChatModel("claude-haiku-5-5");
    expect(again.view().selection?.model).toBe("claude-haiku-5-5");
  });

  it("another provider keeps its model, keys and custom price; a research Claude key becomes its own connection", async () => {
    const config = await RuntimeConfig.load(store, {});
    await config.update("claude", { provider: "ollama", model: "my-local-model", fastModel: "qwen3:4b", baseUrl: "http://host.docker.internal:11434/v1", images: "off", anthropicApiKey: ANT_KEY });
    const m = await ModelsManager.load({ db, secret: SECRET, config, store, env: {} });
    const v = m.view();
    expect(v.connections.map((c) => c.provider).sort()).toEqual(["anthropic", "ollama"]);
    const ollama = v.connections.find((c) => c.provider === "ollama")!;
    expect(ollama.fields).toEqual({ baseUrl: "http://host.docker.internal:11434/v1" });
    expect(ollama.models.map((x) => x.id)).toEqual(["my-local-model", "qwen3:4b"]);
    expect(v.selection).toEqual({ connectionId: ollama.id, model: "my-local-model", fastModel: "qwen3:4b" });
    const active = m.buildActive();
    expect(providerOf(active.client)).toMatchObject({ kind: "ollama", vision: false });
    expect(active.research && providerOf(active.research).kind).toBe("anthropic");
    expect(m.chatModel()).toBeUndefined();
  });

  it("ANTHROPIC_API_KEY alone shows as a locked env connection and keeps today's selection", async () => {
    const env = { ANTHROPIC_API_KEY: ANT_KEY };
    const config = await RuntimeConfig.load(store, env);
    const m = await ModelsManager.load({ db, secret: SECRET, config, store, env });
    const v = m.view();
    expect(v.connections).toEqual([expect.objectContaining({ id: "env-anthropic", provider: "anthropic", lockedByEnv: true, hasKey: true })]);
    expect(v.selection).toEqual({ connectionId: "env-anthropic", model: "claude-opus-5-5", fastModel: "claude-haiku-5-5" });
    await expect(m.remove("env-anthropic")).rejects.toMatchObject({ status: 409 });
    await expect(m.update("env-anthropic", { label: "x" })).rejects.toMatchObject({ status: 409 });
    expect(await connectionKeyFor(db, "anthropic", SECRET)).toBeNull(); // not in the DB; process.env has none in tests
  });

  it("STEWARD_PROVIDER forces the selection onto the env connection; STEWARD_MODEL picks the model", async () => {
    const env = { STEWARD_PROVIDER: "groq", STEWARD_PROVIDER_API_KEY: GROQ_KEY, STEWARD_MODEL: "openai/gpt-oss-20b" };
    const { m } = await manager(env);
    expect(m.view().selection).toEqual({ connectionId: "env", model: "openai/gpt-oss-20b", fastModel: "openai/gpt-oss-20b" });
    expect(m.view().connections[0]).toMatchObject({ id: "env", provider: "groq", lockedByEnv: true, hasKey: true });
    const other = await m.create({ provider: "vercel", fields: { apiKey: "vck_abcdefghijklmnop" } });
    await expect(m.select({ connectionId: other.id, model: "anthropic/claude-opus-5.5" })).rejects.toMatchObject({ status: 409 });
    // The env connection can still be checked (status kept in memory).
    expect(await m.check()).toMatchObject({ ok: true });
    expect(m.view().connections[0]!.status).toBe("ok");
  });

  it("STEWARD_CHAT_MODEL locks the chat model on Claude connections", async () => {
    const env = { ANTHROPIC_API_KEY: ANT_KEY, STEWARD_CHAT_MODEL: "claude-haiku-5-5" };
    const config = await RuntimeConfig.load(store, env);
    const m = await ModelsManager.load({ db, secret: SECRET, config, store, env });
    expect(m.selection()?.model).toBe("claude-haiku-5-5");
    expect(m.chatModelInfo()).toMatchObject({ model: "claude-haiku-5-5", locked: true, applies: true });
    await expect(m.setChatModel("claude-opus-5-5")).rejects.toMatchObject({ status: 409 });
  });
});

describe("decision model choice", () => {
  it("auto uses the fast model without a Nace key; a chosen model is checked before saving", async () => {
    const { m } = await manager();
    const c = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    await m.select({ connectionId: c.id, model: "openai/gpt-oss-120b" });
    expect(m.view().decisions).toEqual({ source: "auto", naceConfigured: false, active: "Groq · GPT OSS 20B" });
    await expect(m.setDecisions({ source: "nace" })).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/Nace API key/) });
    await expect(m.setDecisions({ source: "model", connectionId: c.id })).rejects.toMatchObject({ status: 422 });
  });

  it("saves a model choice only after its tiny decision check answers", async () => {
    const net = fakeNet(groqModels, (url, _init, body) => {
      if (!url.endsWith("/chat/completions")) return;
      if (body?.model === "brand-new-model") return json(400, { error: { message: "model does not support json_schema" } });
      return json(200, { id: "c", object: "chat.completion", created: 1, model: String(body?.model), choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({ probability: 0.7 }) }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
    });
    const { m } = await manager({}, net);
    const c = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    await m.select({ connectionId: c.id, model: "openai/gpt-oss-120b" });
    await expect(m.setDecisions({ source: "model", connectionId: c.id, model: "brand-new-model" })).rejects.toMatchObject({ status: 422, message: "Groq said: 400 model does not support json_schema" });
    expect(m.view().decisions.source).toBe("auto");
    const d = await m.setDecisions({ source: "model", connectionId: c.id, model: "openai/gpt-oss-20b" });
    expect(d).toEqual({ source: "model", connectionId: c.id, model: "openai/gpt-oss-20b", naceConfigured: false, active: "Groq · GPT OSS 20B" });
    const decider = m.decider({ db, client: m.buildActive().client });
    expect(decider.name).toBe("groq:openai/gpt-oss-20b→fast-model");
    expect(await decider.yes("Send it?", { kind: "due_soon", minutes: 30 })).toBe(0.7);
    // Free text never leaves, whatever the source.
    const sent = net.calls.length;
    expect(await decider.yes("Send it?", { title: "Dinner with Priya at the new place" })).toBe(0.5);
    expect(net.calls.length).toBe(sent);
  });
});

describe("connectionKeyFor (for embeddings and voice)", () => {
  it("returns the newest active connection's key and API base; removed ones don't count", async () => {
    const { m } = await manager();
    const c = await m.create({ provider: "groq", fields: { apiKey: GROQ_KEY } });
    expect(await connectionKeyFor(db, "groq", SECRET)).toEqual({ apiKey: GROQ_KEY, baseUrl: "https://api.groq.com/openai/v1" });
    await m.remove(c.id);
    expect(await connectionKeyFor(db, "groq", SECRET)).toBeNull();
  });
});

describe("/api/models routes", () => {
  it("serves the catalog, the view, key hints, connections and selection over HTTP", async () => {
    const { m, config } = await manager();
    const app = createHttpApp({ db, env: { APP_SECRET: SECRET, PUBLIC_URL: "http://localhost:8080" }, store, google: { publicUrl: "http://localhost:8080" }, log: pino({ level: "silent" }), config, models: m });
    const link = await createLoginLink(db, "http://localhost:8080");
    const login = await app.request(`/auth/callback?token=${new URL(link).searchParams.get("token")}`);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const call = (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { cookie, "content-type": "application/json", ...(init.headers ?? {}) } });

    const cat = (await (await call("/api/models/catalog")).json()) as { providers: Array<{ id: string; models: unknown[] }> };
    expect(cat.providers.find((p) => p.id === "anthropic")?.models.length).toBeGreaterThan(5);
    expect(await (await call("/api/models/key-hint", { method: "POST", body: JSON.stringify({ provider: "openai", apiKey: ANT_KEY }) })).json()).toEqual({ matches: false, likelyProvider: "anthropic" });

    const bad = await call("/api/models/connections", { method: "POST", body: JSON.stringify({ provider: "openai", fields: { apiKey: ANT_KEY } }) });
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ suggestedProvider: "anthropic" });

    const created = (await (await call("/api/models/connections", { method: "POST", body: JSON.stringify({ provider: "groq", fields: { apiKey: GROQ_KEY } }) })).json()) as { id: string };
    const sel = await call("/api/models/select", { method: "POST", body: JSON.stringify({ connectionId: created.id, model: "openai/gpt-oss-120b" }) });
    expect(await sel.json()).toMatchObject({ ok: true, selection: { connectionId: created.id } });
    const view = (await (await call("/api/models")).json()) as { connections: unknown[]; selection: unknown; decisions: { source: string } };
    expect(view).toMatchObject({ selection: { model: "openai/gpt-oss-120b" }, decisions: { source: "auto" } });
    expect(JSON.stringify(view)).not.toContain(GROQ_KEY);
    expect((await call(`/api/models/connections/${created.id}`, { method: "DELETE" })).status).toBe(200);
    // The old settings form is gone.
    expect((await call("/api/config/claude", { method: "PUT", body: JSON.stringify({ values: { provider: "openai" } }) })).status).toBe(410);
    // Setup reads the selection.
    expect(((await (await call("/api/setup")).json()) as { steps: Array<{ id: string; done: boolean }> }).steps.find((s) => s.id === "ai")?.done).toBe(false);
  });
});
