/**
 * Embedding models for semantic memory: every provider and model Steward knows, with its price,
 * so the user only picks one and adds a key (or reuses the key of a model connection).
 *
 * Prices and limits were checked against the providers' pricing pages and API docs on 2026-12-20
 * (standard on-demand rates, USD per 1M input tokens). Where a page didn't state something the
 * entry says so in `notes` rather than guess. Update this table, not the code, when prices move.
 *
 * Dimensions: Steward stores 512-dim vectors in a pgvector column (`embeddings.embedding`).
 * Models that can output 512 (a `dimensions`-style parameter, or Matryoshka training so the first 512
 * values are meaningful) store 512. Fixed-size models (mistral-embed 1024, bge-m3 1024…) keep their
 * native size in `embeddings.embedding_any`. Search always filters by model, so sizes never mix.
 */

export type EmbeddingProviderId = "bedrock" | "voyage" | "openai" | "google" | "mistral" | "cohere" | "jina" | "fireworks" | "ollama" | "openai-compatible";

export interface EmbeddingProviderInfo {
  id: EmbeddingProviderId;
  label: string;
  /** Where the note text goes, in plain words. */
  privacy: string;
  /** Needs an API key (Ollama and your own server usually don't; Bedrock uses AWS credentials). */
  needsKey: boolean;
  keyUrl?: string;
  /** Model used when none is chosen. */
  defaultModel: string;
  /** The user supplies the server URL (Ollama, OpenAI-compatible). */
  needsBaseUrl?: boolean;
  defaultBaseUrl?: string;
  /** Any model id is accepted (the list is only suggestions). */
  openModelList?: boolean;
  /** Free tier or credits, if any. */
  freeTier?: string;
}

export interface EmbeddingModelInfo {
  provider: EmbeddingProviderId;
  /** The provider's model id. */
  id: string;
  label: string;
  /** USD per 1M input tokens. 0 = no charge (local). */
  pricePerMTokens: number;
  /** Output size of the model. */
  nativeDims: number;
  /** What Steward stores: 512 when the model can produce it, else `nativeDims`. */
  dims: number;
  /** How `dims` is reached: the API's size parameter, the native size, or Matryoshka truncation here. */
  dimsVia: "param" | "native" | "truncate";
  /** Max input tokens per text. */
  maxInputTokens: number;
  /** Text prefixes some open models were trained with (query vs document). */
  prefix?: { query: string; document: string };
  /** The API doesn't normalise: Steward L2-normalises the vector. */
  normalize?: boolean;
  recommended?: boolean;
  /** Older model kept for existing indexes. */
  legacy?: boolean;
  notes?: string;
}

export const EMBEDDING_STORE_DIMS = 512;

export const EMBEDDING_PROVIDERS: EmbeddingProviderInfo[] = [
  { id: "voyage", label: "Voyage AI", privacy: "Note text is sent to Voyage AI.", needsKey: true, keyUrl: "https://dashboard.voyageai.com/api-keys", defaultModel: "voyage-3.5-lite", freeTier: "200M free tokens per account on the voyage-4 models" },
  { id: "openai", label: "OpenAI", privacy: "Note text is sent to OpenAI.", needsKey: true, keyUrl: "https://platform.openai.com/api-keys", defaultModel: "text-embedding-3-small" },
  { id: "google", label: "Google Gemini", privacy: "Note text is sent to Google (Gemini API).", needsKey: true, keyUrl: "https://aistudio.google.com/apikey", defaultModel: "gemini-embedding-001", freeTier: "Free tier with rate limits (Google may use free-tier data to improve its products)" },
  { id: "mistral", label: "Mistral AI", privacy: "Note text is sent to Mistral AI.", needsKey: true, keyUrl: "https://console.mistral.ai/api-keys", defaultModel: "codestral-embed" },
  { id: "cohere", label: "Cohere", privacy: "Note text is sent to Cohere.", needsKey: true, keyUrl: "https://dashboard.cohere.com/api-keys", defaultModel: "embed-v4.0", freeTier: "Trial keys are free but rate-limited and not for commercial use" },
  { id: "jina", label: "Jina AI", privacy: "Note text is sent to Jina AI.", needsKey: true, keyUrl: "https://jina.ai/api-dashboard", defaultModel: "jina-embeddings-v5-text-nano", freeTier: "10M free tokens for a new key (one-time)" },
  { id: "bedrock", label: "Amazon Bedrock", privacy: "Stays in your AWS account (same trust boundary as Claude on Bedrock).", needsKey: false, defaultModel: "amazon.titan-embed-text-v2:0" },
  { id: "fireworks", label: "Fireworks AI", privacy: "Note text is sent to Fireworks AI.", needsKey: true, keyUrl: "https://fireworks.ai/account/api-keys", defaultModel: "nomic-ai/nomic-embed-text-v1.5" },
  { id: "ollama", label: "Ollama (on your computer)", privacy: "Stays on your machines.", needsKey: false, needsBaseUrl: true, defaultBaseUrl: "http://localhost:11434/v1", defaultModel: "nomic-embed-text", openModelList: true },
  { id: "openai-compatible", label: "Your own server (OpenAI-compatible)", privacy: "Goes to the server you point it at (LM Studio, vLLM, LocalAI, TEI…).", needsKey: false, needsBaseUrl: true, defaultModel: "", openModelList: true },
];

const P512 = { dims: EMBEDDING_STORE_DIMS, dimsVia: "param" as const };
const NOMIC = { query: "search_query: ", document: "search_document: " };
const BGE_QUERY = { query: "Represent this sentence for searching relevant passages: ", document: "" };
const GEMMA = { query: "task: search result | query: ", document: "title: none | text: " };
const QWEN3 = { query: "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ", document: "" };

export const EMBEDDING_MODELS: EmbeddingModelInfo[] = [
  // Voyage AI (docs.voyageai.com/docs/pricing). output_dimension: 256 | 512 | 1024 | 2048.
  { provider: "voyage", id: "voyage-4-lite", label: "Voyage 4 Lite", pricePerMTokens: 0.02, nativeDims: 1024, ...P512, maxInputTokens: 32_000, recommended: true, notes: "Cheapest current Voyage model; 200M free tokens." },
  { provider: "voyage", id: "voyage-4", label: "Voyage 4", pricePerMTokens: 0.06, nativeDims: 1024, ...P512, maxInputTokens: 32_000 },
  { provider: "voyage", id: "voyage-4-large", label: "Voyage 4 Large", pricePerMTokens: 0.12, nativeDims: 1024, ...P512, maxInputTokens: 32_000, notes: "Best Voyage retrieval quality." },
  { provider: "voyage", id: "voyage-code-4", label: "Voyage Code 4", pricePerMTokens: 0.12, nativeDims: 1024, ...P512, maxInputTokens: 32_000, notes: "Tuned for code." },
  { provider: "voyage", id: "voyage-3.5-lite", label: "Voyage 3.5 Lite", pricePerMTokens: 0.02, nativeDims: 1024, ...P512, maxInputTokens: 32_000, legacy: true, notes: "Steward's original default; keeps existing vectors." },
  { provider: "voyage", id: "voyage-3.5", label: "Voyage 3.5", pricePerMTokens: 0.06, nativeDims: 1024, ...P512, maxInputTokens: 32_000, legacy: true },
  { provider: "voyage", id: "voyage-3-large", label: "Voyage 3 Large", pricePerMTokens: 0.18, nativeDims: 1024, ...P512, maxInputTokens: 32_000, legacy: true },
  { provider: "voyage", id: "voyage-code-3", label: "Voyage Code 3", pricePerMTokens: 0.18, nativeDims: 1024, ...P512, maxInputTokens: 32_000, legacy: true },
  { provider: "voyage", id: "voyage-finance-2", label: "Voyage Finance 2", pricePerMTokens: 0.12, nativeDims: 1024, dims: 1024, dimsVia: "native", maxInputTokens: 32_000, notes: "Fixed 1024 dims." },
  { provider: "voyage", id: "voyage-law-2", label: "Voyage Law 2", pricePerMTokens: 0.12, nativeDims: 1024, dims: 1024, dimsVia: "native", maxInputTokens: 16_000, notes: "Fixed 1024 dims." },

  // OpenAI (developers.openai.com/api/docs/pricing). `dimensions` on the 3-series.
  { provider: "openai", id: "text-embedding-3-small", label: "text-embedding-3-small", pricePerMTokens: 0.02, nativeDims: 1536, ...P512, maxInputTokens: 8_191, recommended: true },
  { provider: "openai", id: "text-embedding-3-large", label: "text-embedding-3-large", pricePerMTokens: 0.13, nativeDims: 3072, ...P512, maxInputTokens: 8_191, notes: "Higher quality, 6.5× the price." },
  { provider: "openai", id: "text-embedding-ada-002", label: "text-embedding-ada-002", pricePerMTokens: 0.1, nativeDims: 1536, dims: 1536, dimsVia: "native", maxInputTokens: 8_191, legacy: true, notes: "Fixed 1536 dims; prefer 3-small." },

  // Google Gemini API (aistudio.google.com/docs/pricing). output_dimensionality 128–3072.
  { provider: "google", id: "gemini-embedding-001", label: "Gemini Embedding 001", pricePerMTokens: 0.15, nativeDims: 3072, ...P512, maxInputTokens: 2_048, normalize: true, recommended: true, notes: "Free tier available." },
  { provider: "google", id: "gemini-embedding-2", label: "Gemini Embedding 2", pricePerMTokens: 0.2, nativeDims: 3072, ...P512, maxInputTokens: 8_192, prefix: GEMMA, normalize: true, notes: "Newest (multimodal); free tier available." },

  // Mistral (docs.mistral.ai/inference/pricing).
  { provider: "mistral", id: "codestral-embed", label: "Codestral Embed", pricePerMTokens: 0.15, nativeDims: 1536, ...P512, maxInputTokens: 8_192, recommended: true, notes: "Supports output_dimension; good on prose too." },
  { provider: "mistral", id: "mistral-embed", label: "Mistral Embed", pricePerMTokens: 0.1, nativeDims: 1024, dims: 1024, dimsVia: "native", maxInputTokens: 8_192, notes: "Fixed 1024 dims." },

  // Cohere (docs.cohere.com/reference/embed). Prices from Cohere's docs/Bedrock listing (pricing page no longer lists them).
  { provider: "cohere", id: "embed-v4.0", label: "Embed v4", pricePerMTokens: 0.12, nativeDims: 1536, ...P512, maxInputTokens: 128_000, recommended: true },
  { provider: "cohere", id: "embed-english-v3.0", label: "Embed English v3", pricePerMTokens: 0.1, nativeDims: 1024, dims: 1024, dimsVia: "native", maxInputTokens: 512, legacy: true, notes: "Fixed 1024 dims; 512-token inputs." },
  { provider: "cohere", id: "embed-multilingual-v3.0", label: "Embed Multilingual v3", pricePerMTokens: 0.1, nativeDims: 1024, dims: 1024, dimsVia: "native", maxInputTokens: 512, legacy: true, notes: "Fixed 1024 dims; 512-token inputs." },

  // Jina AI (api.jina.ai/v1/models; token wallet). `dimensions` (Matryoshka).
  { provider: "jina", id: "jina-embeddings-v5-text-nano", label: "Jina v5 Text Nano", pricePerMTokens: 0.02, nativeDims: 768, ...P512, maxInputTokens: 8_192, recommended: true },
  { provider: "jina", id: "jina-embeddings-v5-text-small", label: "Jina v5 Text Small", pricePerMTokens: 0.05, nativeDims: 1024, ...P512, maxInputTokens: 32_000 },
  { provider: "jina", id: "jina-embeddings-v4", label: "Jina v4", pricePerMTokens: 0.05, nativeDims: 2048, ...P512, maxInputTokens: 32_000 },
  { provider: "jina", id: "jina-embeddings-v3", label: "Jina v3", pricePerMTokens: 0.05, nativeDims: 1024, ...P512, maxInputTokens: 8_192, legacy: true },

  // Amazon Bedrock (on-demand; Titan price from AWS's launch post, Cohere from the Bedrock listing).
  { provider: "bedrock", id: "amazon.titan-embed-text-v2:0", label: "Amazon Titan Text Embeddings v2", pricePerMTokens: 0.02, nativeDims: 1024, ...P512, maxInputTokens: 8_192, recommended: true, notes: "Steward's original Bedrock default." },
  { provider: "bedrock", id: "cohere.embed-v4:0", label: "Cohere Embed v4 (Bedrock)", pricePerMTokens: 0.12, nativeDims: 1536, ...P512, maxInputTokens: 128_000 },
  { provider: "bedrock", id: "cohere.embed-english-v3", label: "Cohere Embed English v3 (Bedrock)", pricePerMTokens: 0.1, nativeDims: 1024, dims: 1024, dimsVia: "native", maxInputTokens: 512, legacy: true, notes: "Fixed 1024 dims." },
  { provider: "bedrock", id: "cohere.embed-multilingual-v3", label: "Cohere Embed Multilingual v3 (Bedrock)", pricePerMTokens: 0.1, nativeDims: 1024, dims: 1024, dimsVia: "native", maxInputTokens: 512, legacy: true, notes: "Fixed 1024 dims." },

  // Fireworks AI (fireworks.ai/pricing: ≤150M params $0.008, 150–350M $0.016, Qwen3 8B $0.10). `dimensions` only on nomic v1.5 and Qwen3.
  { provider: "fireworks", id: "nomic-ai/nomic-embed-text-v1.5", label: "Nomic Embed Text v1.5", pricePerMTokens: 0.008, nativeDims: 768, ...P512, maxInputTokens: 8_192, prefix: NOMIC, recommended: true },
  { provider: "fireworks", id: "fireworks/qwen3-embedding-8b", label: "Qwen3 Embedding 8B", pricePerMTokens: 0.1, nativeDims: 4096, ...P512, maxInputTokens: 40_000, prefix: QWEN3, normalize: true, notes: "Strong multilingual model." },
  { provider: "fireworks", id: "mixedbread-ai/mxbai-embed-large-v1", label: "mxbai-embed-large v1", pricePerMTokens: 0.016, nativeDims: 1024, dims: 1024, dimsVia: "native", maxInputTokens: 512, prefix: BGE_QUERY, notes: "Fixed 1024 dims on Fireworks." },
  { provider: "fireworks", id: "BAAI/bge-base-en-v1.5", label: "BGE Base EN v1.5", pricePerMTokens: 0.008, nativeDims: 768, dims: 768, dimsVia: "native", maxInputTokens: 512, prefix: BGE_QUERY, notes: "Fixed 768 dims." },
  { provider: "fireworks", id: "thenlper/gte-large", label: "GTE Large", pricePerMTokens: 0.016, nativeDims: 1024, dims: 1024, dimsVia: "native", maxInputTokens: 512, notes: "Fixed 1024 dims." },

  // Ollama (ollama.com/search?c=embedding). Free, local. `dimensions` is accepted; Matryoshka models are also truncated here.
  { provider: "ollama", id: "nomic-embed-text", label: "nomic-embed-text", pricePerMTokens: 0, nativeDims: 768, dims: EMBEDDING_STORE_DIMS, dimsVia: "truncate", maxInputTokens: 2_048, prefix: NOMIC, recommended: true, notes: "Small and fast (274 MB)." },
  { provider: "ollama", id: "embeddinggemma", label: "EmbeddingGemma", pricePerMTokens: 0, nativeDims: 768, dims: EMBEDDING_STORE_DIMS, dimsVia: "truncate", maxInputTokens: 2_048, prefix: GEMMA, notes: "Google's on-device model; multilingual." },
  { provider: "ollama", id: "mxbai-embed-large", label: "mxbai-embed-large", pricePerMTokens: 0, nativeDims: 1024, dims: EMBEDDING_STORE_DIMS, dimsVia: "truncate", maxInputTokens: 512, prefix: BGE_QUERY },
  { provider: "ollama", id: "snowflake-arctic-embed2", label: "Snowflake Arctic Embed 2", pricePerMTokens: 0, nativeDims: 1024, dims: EMBEDDING_STORE_DIMS, dimsVia: "truncate", maxInputTokens: 8_192, notes: "Multilingual, long inputs." },
  { provider: "ollama", id: "qwen3-embedding:0.6b", label: "Qwen3 Embedding 0.6B", pricePerMTokens: 0, nativeDims: 1024, dims: EMBEDDING_STORE_DIMS, dimsVia: "truncate", maxInputTokens: 32_000, prefix: QWEN3, normalize: true },
  { provider: "ollama", id: "bge-m3", label: "BGE-M3", pricePerMTokens: 0, nativeDims: 1024, dims: 1024, dimsVia: "native", maxInputTokens: 8_192, notes: "Fixed 1024 dims; multilingual." },
  { provider: "ollama", id: "all-minilm", label: "all-MiniLM", pricePerMTokens: 0, nativeDims: 384, dims: 384, dimsVia: "native", maxInputTokens: 256, notes: "Tiny (46 MB); fixed 384 dims, short inputs." },
];

export const embeddingProvider = (id: string): EmbeddingProviderInfo | undefined => EMBEDDING_PROVIDERS.find((p) => p.id === id);
export const embeddingModel = (provider: string, id: string): EmbeddingModelInfo | undefined => EMBEDDING_MODELS.find((m) => m.provider === provider && m.id === id);
export const embeddingModelsFor = (provider: string): EmbeddingModelInfo[] => EMBEDDING_MODELS.filter((m) => m.provider === provider);

/** One-line label for a model picker: "text-embedding-3-small · $0.02/1M tokens · 512 dims". */
export function embeddingChoiceLabel(m: EmbeddingModelInfo): string {
  const price = m.pricePerMTokens === 0 ? "free (local)" : `$${m.pricePerMTokens}/1M tokens`;
  return [m.label === m.id ? m.id : `${m.id} · ${m.label}`, price, `${m.dims} dims`, m.recommended ? "recommended" : m.legacy ? "older" : ""].filter(Boolean).join(" · ");
}
