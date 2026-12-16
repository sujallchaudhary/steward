/**
 * Embedding providers for semantic memory.
 * - bedrock: Amazon Titan Text Embeddings v2 in your own AWS account (same trust boundary as Claude on Bedrock)
 * - voyage:  Voyage AI (Anthropic's recommended embeddings partner); note text is sent to Voyage
 * Both produce 512-dim normalised vectors.
 */
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import type { Embedder } from "@steward/core";
import { fromIni } from "@aws-sdk/credential-providers";

export type EmbeddingsProvider = "bedrock" | "voyage" | "off";

export function bedrockEmbedder(opts: { region: string; profile?: string }): Embedder {
  const client = new BedrockRuntimeClient({ region: opts.region, ...(opts.profile && { credentials: fromIni({ profile: opts.profile }) }) });
  const modelId = "amazon.titan-embed-text-v2:0";
  return {
    model: `bedrock:${modelId}:512`,
    async embed(texts) {
      const out: number[][] = [];
      // Titan v2 embeds one text per call: small concurrency keeps it quick without throttling.
      for (let i = 0; i < texts.length; i += 4) {
        const batch = await Promise.all(
          texts.slice(i, i + 4).map(async (inputText) => {
            const res = await client.send(
              new InvokeModelCommand({
                modelId,
                contentType: "application/json",
                accept: "application/json",
                body: JSON.stringify({ inputText, dimensions: 512, normalize: true }),
              }),
            );
            return (JSON.parse(new TextDecoder().decode(res.body)) as { embedding: number[] }).embedding;
          }),
        );
        out.push(...batch);
      }
      return out;
    },
  };
}

export function voyageEmbedder(apiKey: string): Embedder {
  const model = "voyage-3.5-lite";
  return {
    model: `voyage:${model}:512`,
    async embed(texts, purpose) {
      const res = await fetch("https://api.voyageai.com/v1/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ input: texts, model, input_type: purpose, output_dimension: 512 }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Voyage ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const data = (await res.json()) as { data: Array<{ index: number; embedding: number[] }> };
      return data.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
    },
  };
}

export function createEmbedder(env: {
  EMBEDDINGS_PROVIDER?: EmbeddingsProvider;
  STEWARD_PROVIDER: "anthropic" | "bedrock";
  AWS_REGION?: string;
  AWS_PROFILE?: string;
  VOYAGE_API_KEY?: string;
}): Embedder | null {
  const kind: EmbeddingsProvider =
    env.EMBEDDINGS_PROVIDER ?? (env.STEWARD_PROVIDER === "bedrock" ? "bedrock" : env.VOYAGE_API_KEY ? "voyage" : "off");
  if (kind === "bedrock") {
    const region = env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
    if (!region) throw new Error("EMBEDDINGS_PROVIDER=bedrock needs AWS_REGION");
    return bedrockEmbedder({ region, profile: env.AWS_PROFILE });
  }
  if (kind === "voyage") {
    if (!env.VOYAGE_API_KEY) throw new Error("EMBEDDINGS_PROVIDER=voyage needs VOYAGE_API_KEY");
    return voyageEmbedder(env.VOYAGE_API_KEY);
  }
  return null;
}
