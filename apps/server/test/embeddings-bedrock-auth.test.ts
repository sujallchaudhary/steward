/**
 * Titan embeddings on Bedrock authenticate with the model connection's Bedrock API key (bearer) when
 * there are no access keys. The AWS SDK client is mocked: no network, no AWS credentials.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const made: Array<Record<string, unknown>> = [];
vi.mock("@aws-sdk/client-bedrock-runtime", () => ({
  BedrockRuntimeClient: class {
    constructor(readonly config: Record<string, unknown>) {
      made.push(config);
    }
    async send(cmd: { input: { modelId: string; body: string } }) {
      const body = JSON.parse(cmd.input.body) as { inputText: string };
      return { body: new TextEncoder().encode(JSON.stringify({ embedding: new Array(512).fill(0.01), inputTextTokenCount: body.inputText.length })) };
    }
  },
  InvokeModelCommand: class {
    constructor(readonly input: unknown) {}
  },
}));

const { createEmbedder } = await import("../src/integrations/embeddings.ts");

const KEY = "ABSKexamplebedrockapikey0123456789";
beforeEach(() => {
  made.length = 0;
});

describe("Titan embeddings with a Bedrock API key", () => {
  it("uses the connection's key as a bearer token (no access keys)", async () => {
    const e = createEmbedder({ provider: "bedrock", claudeProvider: "bedrock", aws: { region: "us-east-1", apiKey: KEY } })!;
    const out = await e.embed(["hello"], "document");
    expect(out[0]).toHaveLength(512);
    expect(made).toHaveLength(1);
    const cfg = made[0]!;
    expect(cfg.region).toBe("us-east-1");
    expect(cfg.authSchemePreference).toEqual(["httpBearerAuth"]);
    expect(cfg.credentials).toBeUndefined();
    expect(await (cfg.token as () => Promise<{ token: string }>)()).toEqual({ token: KEY });
  });

  it("falls back to a Bedrock connection's key from the key source", async () => {
    const e = createEmbedder({ provider: "bedrock", claudeProvider: "bedrock", aws: { region: "eu-west-1" }, keySource: async (p) => (p === "bedrock" ? { apiKey: KEY } : null) })!;
    await e.embed(["hi"], "query");
    expect(await (made[0]!.token as () => Promise<{ token: string }>)()).toEqual({ token: KEY });
  });

  it("an access key pair (migrated connection) still signs with SigV4", async () => {
    const e = createEmbedder({ provider: "bedrock", claudeProvider: "bedrock", aws: { region: "us-east-1", accessKeyId: "AKIAEXAMPLEEXAMPLE12", secretAccessKey: "secret/example" } })!;
    await e.embed(["x"], "document");
    expect(made[0]!.credentials).toEqual({ accessKeyId: "AKIAEXAMPLEEXAMPLE12", secretAccessKey: "secret/example" });
    expect(made[0]!.token).toBeUndefined();
  });
});
