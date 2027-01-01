/**
 * Amazon Bedrock with one Bedrock API key: every Bedrock chat model is in the catalog, Claude-only
 * selections keep the Claude SDK, anything else goes through the Converse API (AI SDK). No network:
 * the Converse request is answered by a stubbed fetch.
 */
import { generateText } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aiCostUsd,
  bedrockOnClaudeSdk,
  catalogModels,
  catalogPrice,
  createClaudeClient,
  extrasFor,
  findCatalogModel,
  isBedrockClaudeModel,
  modelPrice,
  providerDef,
  providerOf,
} from "../src/index.ts";

afterEach(() => vi.unstubAllGlobals());

const KEY = "ABSKexamplebedrockapikey0123456789";

describe("Bedrock catalog", () => {
  it("lists every Bedrock chat model with prices, not only Claude", () => {
    const models = catalogModels("bedrock");
    const ids = models.map((m) => m.id);
    for (const id of ["openai.gpt-oss-120b-1:0", "amazon.nova-pro-v1:0", "us.amazon.nova-pro-v1:0", "meta.llama3-3-70b-instruct-v1:0", "deepseek.v3.2", "qwen.qwen3-32b-v1:0", "mistral.mistral-large-3-675b-instruct", "global.anthropic.claude-opus-5-5"]) {
      expect(ids, id).toContain(id);
    }
    expect(models.filter((m) => !m.id.includes("anthropic.claude")).length).toBeGreaterThan(50);
    expect(findCatalogModel("bedrock", "openai.gpt-oss-120b-1:0")).toMatchObject({ name: "gpt-oss-120b", input: ["text"], price: { input: 0.15, output: 0.6 } });
    expect(findCatalogModel("bedrock", "us.amazon.nova-pro-v1:0")?.input).toEqual(["text", "image"]);
    // Specialist models stay out (guard / audio).
    expect(ids.some((id) => /safeguard|voxtral/.test(id))).toBe(false);
  });

  it("recommends global Claude profiles and asks only for a region and one API key", () => {
    const def = providerDef("bedrock")!;
    expect(def.label).toBe("Amazon Bedrock");
    expect(def.recommended).toEqual({ main: "global.anthropic.claude-opus-5-5", fast: "global.anthropic.claude-haiku-5-5" });
    expect(def.fields.map((f) => [f.key, f.type, f.required])).toEqual([
      ["region", "text", true],
      ["apiKey", "secret", true],
    ]);
    expect(def.fields[0]!.options?.map((o) => o.value)).toContain("us-east-1");
    expect(def.fields[1]!.help).toMatch(/long-term/);
    expect(def.accountModels).toBe(true);
  });

  it("finds a model by exact id, then its base model, then another profile of it, for any vendor", () => {
    expect(findCatalogModel("bedrock", "claude-opus-5-5")?.id).toBe("anthropic.claude-opus-5-5");
    expect(findCatalogModel("bedrock", "eu.anthropic.claude-opus-5-5")?.id).toBe("eu.anthropic.claude-opus-5-5");
    // No "eu." gpt-oss profile in the catalog: priced as the base model.
    expect(findCatalogModel("bedrock", "eu.openai.gpt-oss-120b-1:0")?.id).toBe("openai.gpt-oss-120b-1:0");
    // Only a prefixed profile exists (no base entry): another profile of the same model.
    expect(findCatalogModel("bedrock", "eu.amazon.ergo-1.0")?.id).toMatch(/\.amazon\.ergo-1\.0$/);
    // Vendor names are never mistaken for a region prefix.
    expect(findCatalogModel("bedrock", "openai.no-such-model")).toBeUndefined();
  });
});

describe("Bedrock runtime selection", () => {
  it("knows Claude ids in every form", () => {
    for (const id of ["claude-opus-5-5", "anthropic.claude-haiku-5-5", "global.anthropic.claude-opus-5-5", "us-gov.anthropic.claude-sonnet-5", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-5"]) {
      expect(isBedrockClaudeModel(id), id).toBe(true);
    }
    for (const id of ["openai.gpt-oss-120b-1:0", "us.amazon.nova-pro-v1:0", "meta.llama3-3-70b-instruct-v1:0"]) expect(isBedrockClaudeModel(id), id).toBe(false);
    expect(bedrockOnClaudeSdk("global.anthropic.claude-opus-5-5", "global.anthropic.claude-haiku-5-5")).toBe(true);
    expect(bedrockOnClaudeSdk("global.anthropic.claude-opus-5-5", "openai.gpt-oss-20b-1:0")).toBe(false);
  });

  it("both models Claude: the Claude SDK path (prompt caching and effort stay)", () => {
    const c = createClaudeClient({ kind: "bedrock", awsRegion: "us-east-1", bedrockApiKey: KEY, model: "global.anthropic.claude-opus-5-5", fastModel: "global.anthropic.claude-haiku-5-5" });
    expect(c.ai).toBeUndefined();
    expect(c.claudeModels).toEqual({ main: "global.anthropic.claude-opus-5-5", fast: "global.anthropic.claude-haiku-5-5" });
    expect(providerOf(c)).toMatchObject({ kind: "bedrock", label: "Amazon Bedrock (us-east-1)", webSearch: false, serverFallbacks: false });
  });

  it("a non-Claude model: every tier through Converse with the bearer key and region, priced from the catalog", async () => {
    const seen: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        seen.push({ url, auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return new Response(JSON.stringify({ output: { message: { role: "assistant", content: [{ text: "Amazon Bedrock is AWS's model service." }] } }, stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 9, totalTokens: 21 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const c = createClaudeClient({ kind: "bedrock", label: "Amazon Bedrock", awsRegion: "us-west-2", bedrockApiKey: KEY, model: "openai.gpt-oss-120b-1:0", fastModel: "openai.gpt-oss-20b-1:0", vision: false });
    expect(c.ai).toBeDefined();
    expect(c.claudeModels).toBeUndefined();
    expect(c.ai!.modelIds).toEqual({ main: "openai.gpt-oss-120b-1:0", fast: "openai.gpt-oss-20b-1:0" });
    // No Claude-only features on this path.
    const info = providerOf(c);
    expect(info).toMatchObject({ kind: "bedrock", label: "Amazon Bedrock · openai.gpt-oss-120b-1:0", webSearch: false, serverFallbacks: false, vision: false });
    expect(info.extendedCache).toBeUndefined();
    expect(info.toolSearch).toBeUndefined();
    expect(extrasFor(c, "openai.gpt-oss-120b-1:0")).toEqual({});
    expect(c.ai!.prices.main).toEqual(catalogPrice("bedrock", "openai.gpt-oss-120b-1:0"));

    const r = await generateText({ model: c.ai!.model("main"), prompt: "In one sentence, what is Amazon Bedrock?", maxOutputTokens: 512 });
    expect(r.text).toBe("Amazon Bedrock is AWS's model service.");
    expect(seen[0]!.url).toBe("https://bedrock-runtime.us-west-2.amazonaws.com/model/openai.gpt-oss-120b-1%3A0/converse");
    expect(seen[0]!.auth).toBe(`Bearer ${KEY}`);
    expect(seen[0]!.body).toMatchObject({ messages: [{ role: "user", content: [{ text: "In one sentence, what is Amazon Bedrock?" }] }], inferenceConfig: { maxTokens: 512 } });
    await generateText({ model: c.ai!.model("fast"), prompt: "hi" });
    expect(seen[1]!.url).toContain("/model/openai.gpt-oss-20b-1%3A0/converse");
  });

  it("Claude mixed with another model: both tiers on Converse, bare Claude ids get their vendor prefix", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }), { status: 200 });
      }),
    );
    const c = createClaudeClient({ kind: "bedrock", awsRegion: "eu-west-1", bedrockApiKey: KEY, model: "claude-opus-5-5", fastModel: "eu.amazon.nova-lite-v1:0" });
    expect(c.ai).toBeDefined();
    await generateText({ model: c.ai!.model("main"), prompt: "hi" });
    expect(urls[0]).toBe("https://bedrock-runtime.eu-west-1.amazonaws.com/model/anthropic.claude-opus-5-5/converse");
  });

  it("a connection migrated with an access key pair still builds on both paths", () => {
    const legacy = { kind: "bedrock", awsRegion: "us-east-1", awsAccessKeyId: "AKIAEXAMPLEEXAMPLE12", awsSecretAccessKey: "secret/example/key" };
    const claude = createClaudeClient({ ...legacy, model: "claude-opus-5-5", fastModel: "claude-haiku-5-5" });
    expect(claude.ai).toBeUndefined();
    expect(providerOf(claude).kind).toBe("bedrock");
    const converse = createClaudeClient({ ...legacy, model: "us.meta.llama3-3-70b-instruct-v1:0" });
    expect(converse.ai?.modelIds.main).toBe("us.meta.llama3-3-70b-instruct-v1:0");
    expect(() => createClaudeClient({ kind: "bedrock", model: "openai.gpt-oss-120b-1:0" })).toThrow(/region/);
  });
});

describe("Bedrock pricing", () => {
  it("prices a non-Claude id by its exact catalog entry, region prefix included", () => {
    const us = catalogPrice("bedrock", "us.amazon.nova-pro-v1:0")!;
    const eu = catalogPrice("bedrock", "eu.amazon.nova-pro-v1:0")!;
    expect(us).toMatchObject({ input: 0.8, output: 3.2 });
    expect(eu).toMatchObject({ input: 0.92, output: 3.68 });
    expect(modelPrice("eu.amazon.nova-pro-v1:0", "bedrock")).toEqual(eu);
    const c = createClaudeClient({ kind: "bedrock", awsRegion: "eu-central-1", bedrockApiKey: KEY, model: "eu.amazon.nova-pro-v1:0" });
    expect(c.ai!.prices.main).toEqual(eu);
    expect(aiCostUsd(c.ai!, "main", { input: 1_000_000, output: 1_000_000 })).toBeCloseTo(0.92 + 3.68, 6);
  });
});
