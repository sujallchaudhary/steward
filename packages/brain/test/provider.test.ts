import { type DB, createTrack, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ClaudeClient,
  FeatureUnavailableError,
  createClaudeClient,
  estimateCostUsd,
  extrasFor,
  modelFor,
  recommendNext,
  respond,
} from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

const bedrockInfo = { kind: "bedrock" as const, label: "Amazon Bedrock (us-east-1)", webSearch: false, serverFallbacks: false };

describe("provider helpers", () => {
  it("prefixes model ids and drops Claude-API-only fields on Bedrock", () => {
    const bedrock = { beta: {} as ClaudeClient["beta"], provider: bedrockInfo };
    const api = { beta: {} as ClaudeClient["beta"] };
    expect(modelFor(bedrock, "claude-opus-5-5")).toBe("anthropic.claude-opus-5-5");
    expect(modelFor(bedrock, "us.anthropic.claude-opus-5-5")).toBe("us.anthropic.claude-opus-5-5");
    expect(modelFor(api, "claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(extrasFor(bedrock)).toEqual({});
    expect(extrasFor(api)).toEqual({ betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" });
  });

  it("prices Bedrock model ids by their base model", () => {
    const u = { input_tokens: 1_000_000, output_tokens: 0 };
    expect(estimateCostUsd("anthropic.claude-haiku-5-5", u)).toBeCloseTo(0.1);
    expect(estimateCostUsd("us.anthropic.claude-haiku-5-5", u)).toBeCloseTo(0.1);
  });

  it("builds a Bedrock client (no network) and requires a region", () => {
    const prev = { r: process.env.AWS_REGION, d: process.env.AWS_DEFAULT_REGION };
    delete process.env.AWS_REGION;
    delete process.env.AWS_DEFAULT_REGION;
    expect(() => createClaudeClient({ kind: "bedrock" })).toThrow(/AWS_REGION/);
    const c = createClaudeClient({ kind: "bedrock", awsRegion: "us-east-1" });
    expect(c.provider?.label).toBe("Amazon Bedrock (us-east-1)");
    expect(typeof c.beta.messages.toolRunner).toBe("function");
    if (prev.r) process.env.AWS_REGION = prev.r;
    if (prev.d) process.env.AWS_DEFAULT_REGION = prev.d;
  });
});

describe("requests on Bedrock", () => {
  it("the agent sends the prefixed model and no fallbacks/betas", async () => {
    let params: Record<string, unknown> = {};
    const client: ClaudeClient = {
      provider: bedrockInfo,
      beta: {
        messages: {
          toolRunner: (p: Record<string, unknown>) => {
            params = p;
            return (async function* () {
              yield { model: "anthropic.claude-opus-5-5", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } };
            })();
          },
        },
      } as unknown as ClaudeClient["beta"],
    };
    const r = await respond({ db, client }, "hello");
    expect(r.text).toBe("hi");
    expect(params.model).toBe("anthropic.claude-opus-5-5");
    expect(params).not.toHaveProperty("fallbacks");
    expect(params).not.toHaveProperty("betas");
  });

  it("recommendations explain they need web search on Bedrock, and use a research client when given", async () => {
    const t = await createTrack(db, { title: "Rust", milestones: ["Traits"] });
    const bedrock: ClaudeClient = { provider: bedrockInfo, beta: { messages: {} } as unknown as ClaudeClient["beta"] };
    await expect(recommendNext({ db, client: bedrock }, t.id)).rejects.toBeInstanceOf(FeatureUnavailableError);

    const used: string[] = [];
    const research: ClaudeClient = {
      beta: {
        messages: {
          create: async () => {
            used.push("research");
            return { model: "claude-opus-5-5", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "nothing" }] };
          },
        },
      } as unknown as ClaudeClient["beta"],
    };
    const bedrockWithParse: ClaudeClient = {
      provider: bedrockInfo,
      beta: {
        messages: {
          parse: async () => ({ model: "anthropic.claude-haiku-5-5", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, parsed_output: { candidates: [] } }),
        },
      } as unknown as ClaudeClient["beta"],
    };
    expect(await recommendNext({ db, client: bedrockWithParse, researchClient: research }, t.id)).toEqual([]);
    expect(used).toEqual(["research"]);
  });
});

describe("cache write pricing", () => {
  it("bills 1-hour cache writes at 2x input and 5-minute writes at 1.25x", () => {
    const base = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 };
    expect(estimateCostUsd("claude-opus-5-5", base)).toBeCloseTo(5); // no split reported: 1.25 x $4
    expect(estimateCostUsd("claude-opus-5-5", { ...base, cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 0 } })).toBeCloseTo(8);
    expect(estimateCostUsd("claude-opus-5-5", { ...base, cache_creation: { ephemeral_1h_input_tokens: 400_000, ephemeral_5m_input_tokens: 600_000 } })).toBeCloseTo(0.4 * 8 + 0.6 * 5);
  });
});
