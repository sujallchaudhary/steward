/**
 * Key reuse across features: embeddings and voice notes can use the API key of a model connection
 * (e.g. "use the key from your OpenAI connection") instead of asking for the same key twice.
 *
 * A KeySource is injected from index.ts. Precedence everywhere: the feature's own key field, then
 * the KeySource, then nothing (a provider SDK may still read its env var, e.g. OPENAI_API_KEY).
 *
 * Provider ids passed to a KeySource: openai, google, mistral, groq, voyage, cohere, jina, fireworks,
 * deepgram, elevenlabs, assemblyai, ollama, bedrock, openai-compatible.
 */

export interface ProviderAuth {
  apiKey?: string;
  baseUrl?: string;
}

export type KeySource = (provider: string) => Promise<ProviderAuth | null>;

/** Default: no shared connections. */
export const noKeySource: KeySource = async () => null;

export interface ResolvedAuth extends ProviderAuth {
  /** Where the key came from (shown in the dashboard as "uses your OpenAI connection key"). */
  keyFrom: "own" | "connection" | "none";
}

/** Own key wins, then the connection's; a base URL falls back the same way. */
export async function resolveAuth(provider: string, own: ProviderAuth, keys: KeySource = noKeySource): Promise<ResolvedAuth> {
  if (own.apiKey) return { apiKey: own.apiKey, baseUrl: own.baseUrl, keyFrom: "own" };
  let shared: ProviderAuth | null = null;
  try {
    shared = await keys(provider);
  } catch {
    shared = null; // a broken connection store must not break the feature's own settings
  }
  const baseUrl = own.baseUrl ?? shared?.baseUrl;
  return shared?.apiKey ? { apiKey: shared.apiKey, baseUrl, keyFrom: "connection" } : { baseUrl, keyFrom: "none" };
}
