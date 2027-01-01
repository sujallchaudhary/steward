/**
 * Amazon Bedrock connections with one Bedrock API key: the account's models from Bedrock's control
 * plane (bearer auth), the check through whichever path the selection uses, Bedrock's own errors, and
 * connections migrated from the old `claude` section. A fake internet; AWS is never called.
 */
import { type DB, integrations, modelConnections, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { catalogPrice, providerOf } from "@steward/brain";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeConfig } from "../src/config.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { ModelsManager } from "../src/model-connections.ts";

let db: DB;
let close: () => Promise<void>;
let store: IntegrationStore;
const SECRET = "b".repeat(40);
const KEY = "ABSKexamplebedrockapikey0123456789";
const HOST = "https://bedrock.us-east-1.amazonaws.com";
const RUNTIME = "https://bedrock-runtime.us-east-1.amazonaws.com";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "UTC" });
  store = new IntegrationStore(db, SECRET);
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(modelConnections);
  await db.delete(integrations);
});
afterEach(() => vi.unstubAllGlobals());

type Handler = (url: string, init: RequestInit | undefined, body: Record<string, unknown> | null) => Response | undefined;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const converseOk = () => json(200, { output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } });

function fakeNet(...handlers: Handler[]) {
  const calls: Array<{ url: string; method: string; auth: string | null; body: Record<string, unknown> | null }> = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url, method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization"), body });
    for (const h of handlers) {
      const r = h(url, init, body);
      if (r) return r;
    }
    return json(404, { message: `no route for ${url}` });
  });
  vi.stubGlobal("fetch", fn);
  return { fetch: fn as unknown as (url: string, init?: RequestInit) => Promise<Response>, calls };
}

/** Bedrock's control plane for one account (bearer key required). */
const controlPlane =
  (opts: { broken?: () => boolean; denied?: boolean } = {}): Handler =>
  (url, init) => {
    if (!url.startsWith(`${HOST}/`)) return;
    if (opts.broken?.()) return json(500, { message: "Internal server error" });
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${KEY}`) return json(403, { message: "Authentication failed: Please make sure your API Key is valid." });
    if (opts.denied) return json(403, { message: "User: arn:aws:iam::123456789012:user/BedrockAPIKey-abc is not authorized to perform: bedrock:ListFoundationModels because no identity-based policy allows the bedrock:ListFoundationModels action" });
    const u = new URL(url);
    if (u.pathname === "/foundation-models") {
      return json(200, {
        modelSummaries: [
          { modelId: "openai.gpt-oss-120b-1:0", modelName: "gpt-oss-120b", inputModalities: ["TEXT"], outputModalities: ["TEXT"], inferenceTypesSupported: ["ON_DEMAND"] },
          { modelId: "amazon.nova-pro-v1:0", modelName: "Nova Pro", inputModalities: ["TEXT", "IMAGE", "VIDEO"], outputModalities: ["TEXT"], inferenceTypesSupported: ["ON_DEMAND", "INFERENCE_PROFILE"] },
          // Profile-only models can't be called by their own id.
          { modelId: "anthropic.claude-opus-5-5", modelName: "Claude Opus 5.5", inputModalities: ["TEXT", "IMAGE"], outputModalities: ["TEXT"], inferenceTypesSupported: ["INFERENCE_PROFILE"] },
          { modelId: "anthropic.claude-haiku-5-5", modelName: "Claude Haiku 5.5", inputModalities: ["TEXT", "IMAGE"], outputModalities: ["TEXT"], inferenceTypesSupported: ["INFERENCE_PROFILE"] },
          { modelId: "acme.brand-new-v1:0", modelName: "Brand New", inputModalities: ["TEXT"], outputModalities: ["TEXT"], inferenceTypesSupported: ["ON_DEMAND"] },
          { modelId: "amazon.titan-embed-text-v2:0", modelName: "Titan Embeddings", inputModalities: ["TEXT"], outputModalities: ["EMBEDDING"], inferenceTypesSupported: ["ON_DEMAND"] },
        ],
      });
    }
    if (u.pathname === "/inference-profiles") {
      if (u.searchParams.get("nextToken") === "page2") {
        return json(200, {
          inferenceProfileSummaries: [
            { inferenceProfileId: "us.anthropic.claude-opus-5-5", inferenceProfileName: "US Claude Opus 5.5", status: "ACTIVE", type: "SYSTEM_DEFINED" },
            { inferenceProfileId: "us.stability.sd3-5-large-v1:0", inferenceProfileName: "US SD3.5", status: "ACTIVE", type: "SYSTEM_DEFINED" },
          ],
        });
      }
      return json(200, {
        inferenceProfileSummaries: [
          { inferenceProfileId: "global.anthropic.claude-opus-5-5", inferenceProfileName: "Global Claude Opus 5.5", status: "ACTIVE", type: "SYSTEM_DEFINED" },
          { inferenceProfileId: "global.anthropic.claude-haiku-5-5", inferenceProfileName: "Global Claude Haiku 5.5", status: "ACTIVE", type: "SYSTEM_DEFINED" },
          { inferenceProfileId: "us.amazon.nova-pro-v1:0", inferenceProfileName: "US Nova Pro", status: "ACTIVE", type: "SYSTEM_DEFINED" },
        ],
        nextToken: "page2",
      });
    }
    return undefined;
  };

/** Converse, per model id. */
const converse =
  (byModel: Record<string, () => Response> = {}): Handler =>
  (url) => {
    const m = /^https:\/\/bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com\/model\/([^/]+)\/converse$/.exec(url);
    if (!m) return;
    return (byModel[decodeURIComponent(m[1]!)] ?? converseOk)();
  };

async function manager(net = fakeNet(controlPlane(), converse()), env: Record<string, string> = {}) {
  const config = await RuntimeConfig.load(store, env);
  const m = await ModelsManager.load({ db, secret: SECRET, config, store, env, fetch: net.fetch, checkTimeoutMs: 2_000 });
  return { m, config, net };
}

describe("Bedrock: the account's models with one API key", () => {
  it("lists text models and inference profiles with the key as a bearer token, merged with catalog prices", async () => {
    const { m, net } = await manager();
    const c = await m.create({ provider: "bedrock", fields: { region: "us-east-1", apiKey: KEY } });
    expect(c).toMatchObject({ provider: "bedrock", label: "Amazon Bedrock", status: "ok", modelsSource: "account", hasKey: true, fields: { region: "us-east-1" } });
    expect(JSON.stringify(c)).not.toContain(KEY);

    const listing = net.calls.filter((x) => x.url.startsWith(HOST));
    expect(listing.map((x) => x.url)).toEqual([
      `${HOST}/foundation-models?byOutputModality=TEXT`,
      `${HOST}/inference-profiles?maxResults=1000&type=SYSTEM_DEFINED`,
      `${HOST}/inference-profiles?maxResults=1000&type=SYSTEM_DEFINED&nextToken=page2`,
    ]);
    expect(listing.every((x) => x.method === "GET" && x.auth === `Bearer ${KEY}`)).toBe(true);

    const ids = c.models.map((x) => x.id);
    // Recommended first; profile-only base ids, embeddings and non-text profiles are left out.
    expect(ids.slice(0, 2)).toEqual(["global.anthropic.claude-opus-5-5", "global.anthropic.claude-haiku-5-5"]);
    expect(ids.sort()).toEqual(["acme.brand-new-v1:0", "amazon.nova-pro-v1:0", "global.anthropic.claude-haiku-5-5", "global.anthropic.claude-opus-5-5", "openai.gpt-oss-120b-1:0", "us.amazon.nova-pro-v1:0", "us.anthropic.claude-opus-5-5"]);
    const byId = new Map(c.models.map((x) => [x.id, x]));
    expect(byId.get("openai.gpt-oss-120b-1:0")!.price).toEqual(catalogPrice("bedrock", "openai.gpt-oss-120b-1:0"));
    expect(byId.get("us.amazon.nova-pro-v1:0")!.price).toEqual(catalogPrice("bedrock", "us.amazon.nova-pro-v1:0"));
    expect(byId.get("global.anthropic.claude-opus-5-5")).toMatchObject({ recommended: "main", price: { input: 4, output: 20 } });
    // Not in the catalog: listed, unpriced (the spend cap prices it conservatively).
    expect(byId.get("acme.brand-new-v1:0")).toMatchObject({ name: "Brand New", price: null, input: ["text"] });
  });

  it("a failed reload keeps the saved list and says why; a key without list permission falls back to the catalog", async () => {
    let broken = false;
    const { m } = await manager(fakeNet(controlPlane({ broken: () => broken }), converse()));
    const c = await m.create({ provider: "bedrock", fields: { region: "us-east-1", apiKey: KEY } });
    broken = true;
    await expect(m.reload(c.id)).rejects.toMatchObject({ status: 422, message: "Amazon Bedrock said: 500 Internal server error" });
    expect(m.view().connections[0]!.models).toHaveLength(7);

    await db.delete(modelConnections);
    const denied = await manager(fakeNet(controlPlane({ denied: true }), converse()));
    const d = await denied.m.create({ provider: "bedrock", fields: { region: "us-east-1", apiKey: KEY } });
    expect(d).toMatchObject({ status: "unchecked", modelsSource: "catalog" });
    expect(d.models.some((x) => x.id === "openai.gpt-oss-120b-1:0")).toBe(true);
    // A reload still says why.
    await expect(denied.m.reload(d.id)).rejects.toMatchObject({ status: 422, message: expect.stringContaining("not authorized to perform: bedrock:ListFoundationModels") });
  });

  it("needs a region and an API key; a rejected key isn't saved", async () => {
    const { m } = await manager();
    await expect(m.create({ provider: "bedrock", fields: { region: "us-east-1" } })).rejects.toMatchObject({ status: 422, message: "Bedrock API key is required." });
    await expect(m.create({ provider: "bedrock", fields: { region: "mars", apiKey: KEY } })).rejects.toMatchObject({ status: 422, message: "Expected an AWS region like us-east-1." });
    await expect(m.create({ provider: "bedrock", fields: { region: "us-east-1", apiKey: "ABSKwrongkey0000000000" } })).rejects.toMatchObject({ status: 422, message: "Amazon Bedrock said: 403 Authentication failed: Please make sure your API Key is valid." });
    expect(m.view().connections).toHaveLength(0);
  });
});

describe("Bedrock: selection, runtime path and the check", () => {
  it("a GPT-OSS selection runs on Converse (with a tool in the check) and the fast model stays on it", async () => {
    const { m, net } = await manager();
    const c = await m.create({ provider: "bedrock", fields: { region: "us-east-1", apiKey: KEY } });
    const r = await m.select({ connectionId: c.id, model: "openai.gpt-oss-120b-1:0" });
    expect(r).toEqual({ ok: true, selection: { connectionId: c.id, model: "openai.gpt-oss-120b-1:0", fastModel: "openai.gpt-oss-120b-1:0" } });
    const check = net.calls.find((x) => x.url.startsWith(RUNTIME))!;
    expect(check.url).toBe(`${RUNTIME}/model/openai.gpt-oss-120b-1%3A0/converse`);
    expect(check.auth).toBe(`Bearer ${KEY}`);
    expect(check.body).toHaveProperty("toolConfig");
    const active = m.buildActive();
    expect(active.error).toBeUndefined();
    expect(active.client.ai?.modelIds).toEqual({ main: "openai.gpt-oss-120b-1:0", fast: "openai.gpt-oss-120b-1:0" });
    expect(active.client.ai?.prices.main).toEqual(catalogPrice("bedrock", "openai.gpt-oss-120b-1:0"));
    expect(providerOf(active.client)).toMatchObject({ kind: "bedrock", vision: false, serverFallbacks: false });
    // The Claude chat-model choice doesn't apply; Titan "auto" embeddings still see Bedrock.
    expect(m.chatModel()).toBeUndefined();
    expect(m.chatModelInfo()).toMatchObject({ applies: false, provider: "bedrock" });
    await expect(m.setChatModel("claude-sonnet-5-5")).rejects.toMatchObject({ status: 409 });
  });

  it("a Claude selection keeps the Claude SDK, with Haiku in the same inference profile", async () => {
    const net = fakeNet(controlPlane(), converse(), (url) =>
      url.startsWith("https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages")
        ? json(200, { id: "msg_1", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } })
        : undefined,
    );
    const { m } = await manager(net);
    const c = await m.create({ provider: "bedrock", fields: { region: "us-east-1", apiKey: KEY } });
    const r = await m.select({ connectionId: c.id, model: "global.anthropic.claude-opus-5-5" });
    expect(r.selection).toEqual({ connectionId: c.id, model: "global.anthropic.claude-opus-5-5", fastModel: "global.anthropic.claude-haiku-5-5" });
    expect(r.ok).toBe(true);
    const probe = net.calls.find((x) => x.url.includes("bedrock-mantle"))!;
    expect(probe.body).toMatchObject({ model: "global.anthropic.claude-opus-5-5" });
    expect(probe.auth).toBe(`Bearer ${KEY}`);
    const active = m.buildActive();
    expect(active.client.ai).toBeUndefined();
    expect(active.client.claudeModels).toEqual({ main: "global.anthropic.claude-opus-5-5", fast: "global.anthropic.claude-haiku-5-5" });
    expect(m.chatModel()).toBe("global.anthropic.claude-opus-5-5");
    // The chat model picker's bare Claude ids join the current profile.
    expect(await m.setChatModel("claude-haiku-5-5")).toBe("global.anthropic.claude-haiku-5-5");
  });

  it("Bedrock's own error comes through verbatim, with the key redacted", async () => {
    const denied = () =>
      json(403, { message: `User: arn:aws:iam::123456789012:user/BedrockAPIKey-abc is not authorized to perform: bedrock:InvokeModel on resource: arn:aws:bedrock:us-east-1::foundation-model/openai.gpt-oss-120b-1:0 (key ${KEY})` });
    const { m } = await manager(fakeNet(controlPlane(), converse({ "openai.gpt-oss-120b-1:0": denied, "us.amazon.nova-pro-v1:0": denied })));
    const c = await m.create({ provider: "bedrock", fields: { region: "us-east-1", apiKey: KEY } });
    const r = await m.select({ connectionId: c.id, model: "openai.gpt-oss-120b-1:0", fastModel: "us.amazon.nova-pro-v1:0" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^Amazon Bedrock said: 403 User: arn:aws:iam::123456789012:user\/BedrockAPIKey-abc is not authorized to perform: bedrock:InvokeModel/);
    expect(r.error).toContain("[redacted]");
    expect(r.error).not.toContain(KEY);
    expect(r.fallback).toBeUndefined();
    expect(m.view().connections[0]).toMatchObject({ status: "error" });
  });

  it("a model without tool use fails the check with Bedrock's reason; a 429 throttle is not a failure", async () => {
    const { m } = await manager(
      fakeNet(
        controlPlane(),
        converse({
          "acme.brand-new-v1:0": () => json(400, { message: "This model doesn't support tool use." }),
          "amazon.nova-pro-v1:0": () => json(429, { message: "Too many requests, please wait before trying again." }),
        }),
      ),
    );
    const c = await m.create({ provider: "bedrock", fields: { region: "us-east-1", apiKey: KEY } });
    const bad = await m.select({ connectionId: c.id, model: "acme.brand-new-v1:0" });
    expect(bad.ok).toBe(false);
    expect(bad.error).toBe("Amazon Bedrock said: 400 This model doesn't support tool use. (Steward needs a model that supports tool use; choose another)");
    const busy = await m.select({ connectionId: c.id, model: "amazon.nova-pro-v1:0" });
    expect(busy.ok).toBe(true);
  });
});

describe("Bedrock connections migrated from the old claude section", () => {
  it("an access key pair keeps working: no API key needed, catalog list, Claude SDK, keys kept on edit", async () => {
    const config = await RuntimeConfig.load(store, {});
    await config.update("claude", { provider: "bedrock", awsRegion: "eu-west-1", awsAccessKeyId: "AKIAEXAMPLEEXAMPLE12", awsSecretAccessKey: "secret/example/key" });
    const net = fakeNet();
    const m = await ModelsManager.load({ db, secret: SECRET, config, store, env: {}, fetch: net.fetch });
    const v = m.view();
    expect(v.connections).toHaveLength(1);
    const c = v.connections[0]!;
    expect(c).toMatchObject({ provider: "bedrock", status: "unchecked", modelsSource: "catalog", hasKey: true, fields: { region: "eu-west-1" } });
    expect(v.selection).toEqual({ connectionId: c.id, model: "claude-opus-5-5", fastModel: "claude-haiku-5-5" });
    const active = m.buildActive();
    expect(active.error).toBeUndefined();
    expect(active.client.ai).toBeUndefined();
    expect(providerOf(active.client)).toMatchObject({ kind: "bedrock", label: "Amazon Bedrock (eu-west-1)" });
    expect(m.ready()).toBe(true);
    // Reload without an API key: the catalog, no network.
    await m.reload(c.id);
    expect(net.calls).toHaveLength(0);
    // Editing the region keeps the hidden access keys.
    await m.update(c.id, { fields: { region: "eu-central-1", apiKey: "" } });
    expect(m.fieldsFor("bedrock")).toEqual({ region: "eu-central-1", accessKeyId: "AKIAEXAMPLEEXAMPLE12", secretAccessKey: "secret/example/key" });
    // And it can switch to a non-Claude model (Converse, signed with the same keys).
    await m.select({ connectionId: c.id, model: "eu.amazon.nova-pro-v1:0" }).catch(() => undefined);
    expect(m.buildActive().client.ai?.modelIds.main).toBe("eu.amazon.nova-pro-v1:0");
  });
});
