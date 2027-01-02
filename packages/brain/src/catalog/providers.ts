/**
 * Model providers and their bundled catalogs (nod-style onboarding: pick a provider, paste a key,
 * choose a model; prices are already known).
 *
 * Model data (ids, names, prices, context windows) comes from `models.json`, generated from pi-ai's
 * provider data by `scripts/update-model-catalog.mjs` (MIT, see THIRD_PARTY_NOTICES.md). Everything
 * else here (labels, key pages, key formats, fields, base URLs, recommended models, how Steward talks
 * to the provider) is hand-curated.
 *
 * Runtimes:
 *   - "claude":  the Claude API through the Claude SDK (prompt caching, effort, fallbacks, web search)
 *   - "bedrock": Amazon Bedrock with one Bedrock API key. When the main and fast models are both
 *                Claude, through the Claude SDK (AnthropicBedrockMantle: prompt caching, effort);
 *                otherwise every model through the AI SDK's Converse API (`@ai-sdk/amazon-bedrock`)
 *   - "openai" / "google": the Vercel AI SDK's native providers
 *   - "compat": `@ai-sdk/openai-compatible` against the provider's fixed base URL
 *   - "chatgpt": the owner's ChatGPT Plus/Pro plan (OAuth sign-in, no key) through the AI SDK's OpenAI
 *                Responses model with the plan route's fetch (chatgpt.ts)
 */
import { readFileSync } from "node:fs";

export type Modality = "text" | "image";
/** USD per 1M tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}
export interface CatalogModel {
  id: string;
  name: string;
  input: Modality[];
  reasoning: boolean;
  contextWindow: number | null;
  maxOutput: number | null;
  /** null = unknown (custom / local); zeros = free. */
  price: ModelPrice | null;
  free?: boolean;
  recommended?: "main" | "fast";
  /** Paid by the owner's plan (ChatGPT): shown as "Your plan" instead of a price; recorded at $0. */
  plan?: boolean;
}
export interface FieldSpec {
  key: string;
  label: string;
  type: "secret" | "text" | "url" | "select";
  required: boolean;
  placeholder?: string;
  help?: string;
  /** "select": the only allowed values. "text": suggestions (any value may be typed). */
  options?: { value: string; label: string }[];
}
export type ProviderRuntime = "claude" | "bedrock" | "openai" | "google" | "compat" | "chatgpt";
export interface ProviderEntry {
  id: string;
  label: string;
  group: "popular" | "more" | "local";
  blurb: string;
  keyUrl?: string;
  keyPattern?: string;
  fields: FieldSpec[];
  accountModels: boolean;
  recommended: { main: string; fast: string } | null;
  models: CatalogModel[];
  features: { caching: boolean; webSearch: boolean; vision: boolean };
  /** Connected by a sign-in flow instead of a key form ("chatgpt": Continue with ChatGPT). */
  signIn?: "chatgpt";
  /** Usage is paid by the owner's plan (shown instead of prices; spend caps don't apply). */
  planUsage?: boolean;
}

/** Hand-curated provider facts plus how Steward calls it. */
export interface ProviderDef extends Omit<ProviderEntry, "models"> {
  runtime: ProviderRuntime;
  /** Fixed API base (for "compat" and the model list). User-supplied only for local / custom / Azure. */
  baseUrl?: (fields: Record<string, string>) => string | undefined;
  /** Distinctive key prefixes, for mismatch hints (format only). */
  keyPrefixes?: string[];
  /** The id sent on the wire when it differs from the model id (Azure: the deployment name). */
  wireModel?: (model: string, fields: Record<string, string>) => string;
  /** False when the API rejects `response_format: json_schema` (structured output falls back to JSON mode). */
  structuredOutputs?: boolean;
  /** Extra headers (Azure's api-key). */
  headers?: (fields: Record<string, string>) => Record<string, string>;
  /** Models are priced from a custom per-connection price (local / unknown servers). */
  customPrice?: boolean;
  /** Environment variable holding this provider's key (shown read-only when set). */
  envKey?: string;
}

const API_KEY = (help?: string, placeholder?: string): FieldSpec => ({ key: "apiKey", label: "API key", type: "secret", required: true, ...(placeholder && { placeholder }), ...(help && { help }) });
const OPTIONAL_KEY: FieldSpec = { key: "apiKey", label: "API key (optional)", type: "secret", required: false, help: "Only if the server asks for one." };
const PRICE_FIELDS: FieldSpec[] = [
  { key: "inputPricePerM", label: "Input price (USD per million tokens, optional)", type: "text", required: false, placeholder: "0", help: "Only for models Steward has no price for, so the daily spending cap works. Leave empty for free / local models." },
  { key: "outputPricePerM", label: "Output price (USD per million tokens, optional)", type: "text", required: false, placeholder: "0" },
];
const NO_FEATURES = { caching: false, webSearch: false, vision: true };
const fixed = (url: string) => () => url;

/** Bedrock regions offered as suggestions (any AWS region name can be typed). */
export const BEDROCK_REGIONS = [
  "us-east-1",
  "us-east-2",
  "us-west-2",
  "ca-central-1",
  "sa-east-1",
  "eu-central-1",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "eu-north-1",
  "eu-south-1",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-south-1",
  "ap-southeast-1",
  "ap-southeast-2",
];

export const OPENAI_REGIONS: Record<string, string> = {
  global: "https://api.openai.com/v1",
  eu: "https://eu.api.openai.com/v1",
  us: "https://us.api.openai.com/v1",
};

/** Base URL of an Azure OpenAI resource's v1 API (an address ending at the resource or /openai gets /openai/v1). */
export function azureBaseUrl(endpoint: string | undefined): string | undefined {
  if (!endpoint) return undefined;
  const u = endpoint.trim().replace(/\/+$/, "");
  if (/\/openai\/v1$/.test(u)) return u;
  if (/\/openai$/.test(u)) return `${u}/v1`;
  try {
    return new URL(u).pathname === "/" || new URL(u).pathname === "" ? `${u}/openai/v1` : u;
  } catch {
    return undefined;
  }
}

export const PROVIDER_DEFS: ProviderDef[] = [
  {
    id: "anthropic",
    label: "Anthropic (Claude)",
    group: "popular",
    blurb: "Claude Opus, Sonnet and Haiku. Best results in Steward: prompt caching and web research included.",
    keyUrl: "https://platform.claude.com/settings/keys",
    keyPattern: "^sk-ant-[A-Za-z0-9_-]{20,}$",
    keyPrefixes: ["sk-ant-"],
    fields: [API_KEY("From the Claude Console.", "sk-ant-…")],
    accountModels: true,
    recommended: { main: "claude-opus-5-5", fast: "claude-haiku-5-5" },
    features: { caching: true, webSearch: true, vision: true },
    runtime: "claude",
    baseUrl: fixed("https://api.anthropic.com"),
    envKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "openai",
    label: "OpenAI",
    group: "popular",
    blurb: "GPT models with your OpenAI API key.",
    keyUrl: "https://platform.openai.com/api-keys",
    keyPattern: "^sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}$",
    keyPrefixes: ["sk-proj-", "sk-svcacct-"],
    fields: [
      API_KEY(undefined, "sk-proj-…"),
      {
        key: "region",
        label: "API region",
        type: "select",
        required: false,
        help: "The region of your OpenAI API project. Leave Global for a project without a regional restriction.",
        options: [
          { value: "global", label: "Global" },
          { value: "eu", label: "Europe (EEA + Switzerland)" },
          { value: "us", label: "United States" },
        ],
      },
    ],
    accountModels: true,
    recommended: { main: "gpt-6.2-sol", fast: "gpt-6-luna" },
    features: NO_FEATURES,
    runtime: "openai",
    baseUrl: (f) => OPENAI_REGIONS[f.region ?? "global"] ?? OPENAI_REGIONS.global,
    envKey: "OPENAI_API_KEY",
  },
  {
    id: "chatgpt",
    label: "ChatGPT (your plan)",
    group: "popular",
    blurb: "Use your ChatGPT Plus or Pro plan instead of an API key. Requests count toward your plan's limits.",
    // No key form: the connection is created by Continue with ChatGPT (apps/server/src/chatgpt-plan.ts).
    fields: [],
    accountModels: true,
    recommended: null,
    features: NO_FEATURES,
    runtime: "chatgpt",
    signIn: "chatgpt",
    planUsage: true,
  },
  {
    id: "google",
    label: "Google Gemini",
    group: "popular",
    blurb: "Gemini with an AI Studio key. Has a free tier (with different data-use terms).",
    keyUrl: "https://aistudio.google.com/api-keys",
    keyPattern: "^AIza[0-9A-Za-z_-]{30,}$",
    keyPrefixes: ["AIza"],
    fields: [API_KEY(undefined, "AIza…")],
    accountModels: true,
    recommended: { main: "gemini-4-hydrogen", fast: "gemini-3.8-flash" },
    features: NO_FEATURES,
    runtime: "google",
    baseUrl: fixed("https://generativelanguage.googleapis.com/v1beta"),
    envKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    group: "popular",
    blurb: "Hundreds of models from every lab with one key and one bill.",
    keyUrl: "https://openrouter.ai/settings/keys",
    keyPattern: "^sk-or-[A-Za-z0-9_-]{20,}$",
    keyPrefixes: ["sk-or-"],
    fields: [API_KEY(undefined, "sk-or-…")],
    accountModels: true,
    recommended: { main: "anthropic/claude-opus-5.5", fast: "anthropic/claude-haiku-5.5" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://openrouter.ai/api/v1"),
    envKey: "OPENROUTER_API_KEY",
  },
  {
    id: "bedrock",
    label: "Amazon Bedrock",
    group: "popular",
    blurb: "Claude, GPT-OSS, Llama, Nova, Mistral, DeepSeek and more on your AWS account, with one Bedrock API key.",
    keyUrl: "https://console.aws.amazon.com/bedrock/home#/api-keys",
    keyPrefixes: ["ABSK", "bedrock-api-key-"],
    fields: [
      {
        key: "region",
        label: "AWS region",
        // Typed values are allowed (new regions); the options are suggestions.
        type: "text",
        required: true,
        placeholder: "us-east-1",
        help: "The region your Bedrock API key and model access are in. Cross-region profiles (global., us., eu.…) can route to other regions.",
        options: BEDROCK_REGIONS.map((r) => ({ value: r, label: r })),
      },
      {
        key: "apiKey",
        label: "Bedrock API key",
        type: "secret",
        required: true,
        placeholder: "ABSK…",
        help: "Create a long-term key in the Bedrock console (API keys). Short-term keys expire within hours, and Steward would stop working.",
      },
    ],
    accountModels: true,
    // Cross-region (global) profiles: the newest Claude models are invoked through an inference profile.
    recommended: { main: "global.anthropic.claude-opus-5-5", fast: "global.anthropic.claude-haiku-5-5" },
    features: { caching: true, webSearch: false, vision: true },
    runtime: "bedrock",
    envKey: "AWS_BEARER_TOKEN_BEDROCK",
  },
  {
    id: "groq",
    label: "Groq",
    group: "more",
    blurb: "Very fast open models (gpt-oss, Qwen). Good for quick decisions.",
    keyUrl: "https://console.groq.com/keys",
    keyPattern: "^gsk_[A-Za-z0-9]{20,}$",
    keyPrefixes: ["gsk_"],
    fields: [API_KEY(undefined, "gsk_…")],
    accountModels: true,
    recommended: { main: "openai/gpt-oss-120b", fast: "openai/gpt-oss-20b" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://api.groq.com/openai/v1"),
    envKey: "GROQ_API_KEY",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    group: "more",
    blurb: "DeepSeek V4 models at low prices.",
    keyUrl: "https://platform.deepseek.com/api_keys",
    fields: [API_KEY(undefined, "sk-…")],
    accountModels: true,
    recommended: { main: "deepseek-v4-pro", fast: "deepseek-flash" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://api.deepseek.com"),
    structuredOutputs: false,
    envKey: "DEEPSEEK_API_KEY",
  },
  {
    id: "mistral",
    label: "Mistral",
    group: "more",
    blurb: "Mistral Large, Medium and Small (EU-hosted).",
    keyUrl: "https://console.mistral.ai/api-keys",
    fields: [API_KEY()],
    accountModels: true,
    recommended: { main: "mistral-large-latest", fast: "mistral-small-latest" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://api.mistral.ai/v1"),
    envKey: "MISTRAL_API_KEY",
  },
  {
    id: "xai",
    label: "xAI (Grok)",
    group: "more",
    blurb: "Grok models.",
    keyUrl: "https://console.x.ai",
    keyPattern: "^xai-[A-Za-z0-9]{20,}$",
    keyPrefixes: ["xai-"],
    fields: [API_KEY(undefined, "xai-…")],
    accountModels: true,
    recommended: { main: "grok-4.7", fast: "grok-4.3" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://api.x.ai/v1"),
    envKey: "XAI_API_KEY",
  },
  {
    id: "together",
    label: "Together AI",
    group: "more",
    blurb: "Open models (Kimi, Qwen, DeepSeek, GLM) on Together's cloud.",
    keyUrl: "https://api.together.ai/settings/api-keys",
    fields: [API_KEY()],
    accountModels: true,
    recommended: { main: "moonshotai/Kimi-K3.1-Pro", fast: "Qwen/Qwen3.8-Flash" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://api.together.ai/v1"),
    envKey: "TOGETHER_API_KEY",
  },
  {
    id: "fireworks",
    label: "Fireworks AI",
    group: "more",
    blurb: "Fast hosting for open models.",
    keyUrl: "https://app.fireworks.ai/settings/users/api-keys",
    keyPattern: "^fw_[A-Za-z0-9]{20,}$",
    keyPrefixes: ["fw_"],
    fields: [API_KEY(undefined, "fw_…")],
    accountModels: true,
    recommended: { main: "accounts/fireworks/models/kimi-k3p1-pro", fast: "accounts/fireworks/models/glm-5p3-flash" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://api.fireworks.ai/inference/v1"),
    envKey: "FIREWORKS_API_KEY",
  },
  {
    id: "cerebras",
    label: "Cerebras",
    group: "more",
    blurb: "Extremely fast inference for a few open models.",
    keyUrl: "https://cloud.cerebras.ai/platform",
    keyPattern: "^csk-[A-Za-z0-9]{20,}$",
    keyPrefixes: ["csk-"],
    fields: [API_KEY(undefined, "csk-…")],
    accountModels: true,
    recommended: { main: "gpt-oss-120b", fast: "gpt-oss-120b" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://api.cerebras.ai/v1"),
    envKey: "CEREBRAS_API_KEY",
  },
  {
    id: "moonshot",
    label: "Moonshot AI (Kimi)",
    group: "more",
    blurb: "Kimi models from Moonshot.",
    keyUrl: "https://platform.moonshot.ai/console/api-keys",
    fields: [
      API_KEY(undefined, "sk-…"),
      {
        key: "region",
        label: "Region",
        type: "select",
        required: false,
        help: "Keys work only in the region that issued them.",
        options: [
          { value: "global", label: "International (moonshot.ai)" },
          { value: "cn", label: "China (moonshot.cn)" },
        ],
      },
    ],
    accountModels: true,
    recommended: { main: "kimi-k3.1-pro", fast: "kimi-k2.6" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: (f) => (f.region === "cn" ? "https://api.moonshot.cn/v1" : "https://api.moonshot.ai/v1"),
    structuredOutputs: false,
    envKey: "MOONSHOT_API_KEY",
  },
  {
    id: "zai",
    label: "Z.AI (GLM)",
    group: "more",
    blurb: "GLM models from Z.AI, pay as you go or with the GLM Coding Plan.",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    fields: [
      API_KEY(),
      {
        key: "plan",
        label: "Plan",
        type: "select",
        required: false,
        options: [
          { value: "api", label: "Pay as you go (API)" },
          { value: "coding", label: "GLM Coding Plan" },
        ],
      },
    ],
    accountModels: false,
    recommended: { main: "glm-5.4", fast: "glm-5.3-flash" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: (f) => (f.plan === "coding" ? "https://api.z.ai/api/coding/paas/v4" : "https://api.z.ai/api/paas/v4"),
    structuredOutputs: false,
    envKey: "ZAI_API_KEY",
  },
  {
    id: "minimax",
    label: "MiniMax",
    group: "more",
    blurb: "MiniMax M-series models.",
    keyUrl: "https://platform.minimax.io/user-center/basic-information/interface-key",
    fields: [
      API_KEY(),
      {
        key: "region",
        label: "Region",
        type: "select",
        required: false,
        options: [
          { value: "global", label: "International (minimax.io)" },
          { value: "cn", label: "China (minimaxi.com)" },
        ],
      },
    ],
    accountModels: false,
    recommended: { main: "MiniMax-M4", fast: "MiniMax-M3.1-Flash" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: (f) => (f.region === "cn" ? "https://api.minimaxi.com/v1" : "https://api.minimax.io/v1"),
    structuredOutputs: false,
    envKey: "MINIMAX_API_KEY",
  },
  {
    id: "nvidia",
    label: "NVIDIA",
    group: "more",
    blurb: "Hosted open models on build.nvidia.com (free trial credits).",
    keyUrl: "https://build.nvidia.com/settings/api-keys",
    keyPattern: "^nvapi-[A-Za-z0-9_-]{20,}$",
    keyPrefixes: ["nvapi-"],
    fields: [API_KEY(undefined, "nvapi-…")],
    accountModels: true,
    recommended: { main: "moonshotai/kimi-k3.1-pro", fast: "nvidia/nemotron-3.5-lightning-30b-a3b" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://integrate.api.nvidia.com/v1"),
    envKey: "NVIDIA_API_KEY",
  },
  {
    id: "huggingface",
    label: "Hugging Face",
    group: "more",
    blurb: "Open models through Hugging Face Inference Providers.",
    keyUrl: "https://huggingface.co/settings/tokens",
    keyPattern: "^hf_[A-Za-z0-9]{20,}$",
    keyPrefixes: ["hf_"],
    fields: [API_KEY("A token with the \"Make calls to Inference Providers\" permission.", "hf_…")],
    accountModels: false,
    recommended: { main: "moonshotai/Kimi-K3.1-Pro", fast: "zai-org/GLM-5.3-Flash" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://router.huggingface.co/v1"),
    envKey: "HF_TOKEN",
  },
  {
    id: "vercel",
    label: "Vercel AI Gateway",
    group: "more",
    blurb: "Models from every major lab through Vercel's gateway.",
    keyUrl: "https://vercel.com/dashboard/ai-gateway/api-keys",
    fields: [API_KEY()],
    accountModels: false,
    recommended: { main: "anthropic/claude-opus-5.5", fast: "anthropic/claude-haiku-5.5" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://ai-gateway.vercel.sh/v1"),
    envKey: "AI_GATEWAY_API_KEY",
  },
  {
    id: "vertex",
    label: "Google Vertex AI",
    group: "more",
    blurb: "Gemini on Google Cloud with a Vertex AI API key (express mode or a service-account-bound key).",
    keyUrl: "https://console.cloud.google.com/vertex-ai",
    keyPattern: "^AQ\\.[A-Za-z0-9_-]{20,}$|^AIza[0-9A-Za-z_-]{30,}$",
    keyPrefixes: ["AQ."],
    fields: [API_KEY("A Vertex AI API key. Requests go to Vertex AI's global endpoint.")],
    accountModels: false,
    recommended: { main: "gemini-4-hydrogen", fast: "gemini-3.8-flash" },
    features: NO_FEATURES,
    runtime: "google",
    baseUrl: fixed("https://aiplatform.googleapis.com/v1/publishers/google"),
    envKey: "GOOGLE_CLOUD_API_KEY",
  },
  {
    id: "azure",
    label: "Azure OpenAI",
    group: "more",
    blurb: "Your own Azure OpenAI deployment. One connection per deployment.",
    keyUrl: "https://ai.azure.com",
    fields: [
      { key: "endpoint", label: "Endpoint", type: "url", required: true, placeholder: "https://your-resource.openai.azure.com", help: "An address ending at the resource or at /openai gets /openai/v1 added; any other path is used as entered." },
      { key: "deployment", label: "Deployment name", type: "text", required: true, placeholder: "gpt-6-sol" },
      API_KEY(),
    ],
    accountModels: false,
    recommended: { main: "gpt-6.2-sol", fast: "gpt-6-luna" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: (f) => azureBaseUrl(f.endpoint),
    // Requests name the deployment; the chosen catalog model sets prices and limits.
    wireModel: (model, f) => f.deployment?.trim() || model,
    headers: (f): Record<string, string> => (f.apiKey ? { "api-key": f.apiKey } : {}),
    envKey: "AZURE_OPENAI_API_KEY",
  },
  {
    id: "cloudflare-workers-ai",
    label: "Cloudflare Workers AI",
    group: "more",
    blurb: "Open models on Cloudflare's network.",
    keyUrl: "https://dash.cloudflare.com/profile/api-tokens",
    fields: [
      { key: "accountId", label: "Account ID", type: "text", required: true, placeholder: "32 hexadecimal characters" },
      API_KEY("A token with Workers AI Read and Edit permissions."),
    ],
    accountModels: false,
    recommended: { main: "@cf/zai-org/glm-5.3", fast: "@cf/openai/gpt-oss-20b" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: (f) => (f.accountId ? `https://api.cloudflare.com/client/v4/accounts/${f.accountId}/ai/v1` : undefined),
    envKey: "CLOUDFLARE_WORKERS_AI_API_KEY",
  },
  {
    id: "cloudflare-ai-gateway",
    label: "Cloudflare AI Gateway",
    group: "more",
    blurb: "Models from many providers through your Cloudflare AI Gateway (unified billing or your stored provider keys).",
    keyUrl: "https://dash.cloudflare.com/profile/api-tokens",
    fields: [
      { key: "accountId", label: "Account ID", type: "text", required: true, placeholder: "32 hexadecimal characters" },
      { key: "gatewayId", label: "Gateway ID", type: "text", required: true, placeholder: "my-gateway" },
      API_KEY("A token with AI Gateway Run permission."),
    ],
    accountModels: false,
    recommended: { main: "anthropic/claude-opus-5-5", fast: "anthropic/claude-haiku-5-5" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: (f) => (f.accountId && f.gatewayId ? `https://gateway.ai.cloudflare.com/v1/${f.accountId}/${f.gatewayId}/compat` : undefined),
    headers: (f): Record<string, string> => (f.apiKey ? { "cf-aig-authorization": `Bearer ${f.apiKey}` } : {}),
    envKey: "CLOUDFLARE_AI_GATEWAY_API_KEY",
  },
  {
    id: "baseten",
    label: "Baseten",
    group: "more",
    blurb: "Open models on Baseten's Model APIs.",
    keyUrl: "https://app.baseten.co/settings/api_keys",
    fields: [API_KEY()],
    accountModels: false,
    recommended: { main: "moonshotai/Kimi-K3.1-Pro", fast: "zai-org/GLM-5.3-Flash" },
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: fixed("https://inference.baseten.co/v1"),
    envKey: "BASETEN_API_KEY",
  },
  {
    id: "ollama",
    label: "Ollama (on your computer)",
    group: "local",
    blurb: "Models running on your own machine. Free, private; quality depends on the model.",
    fields: [
      { key: "baseUrl", label: "Server address", type: "url", required: false, placeholder: "http://localhost:11434/v1", help: "From Docker: http://host.docker.internal:11434/v1" },
      OPTIONAL_KEY,
      ...PRICE_FIELDS,
    ],
    accountModels: true,
    recommended: null,
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: (f) => f.baseUrl?.trim() || "http://localhost:11434/v1",
    customPrice: true,
  },
  {
    id: "openai-compatible",
    label: "OpenAI-compatible server",
    group: "local",
    blurb: "LM Studio, vLLM, llama.cpp, LiteLLM or any hosted OpenAI-compatible API.",
    fields: [
      { key: "baseUrl", label: "Server address", type: "url", required: true, placeholder: "http://localhost:1234/v1", help: "Its OpenAI-compatible endpoint (it must serve /chat/completions)." },
      OPTIONAL_KEY,
      ...PRICE_FIELDS,
    ],
    accountModels: true,
    recommended: null,
    features: NO_FEATURES,
    runtime: "compat",
    baseUrl: (f) => f.baseUrl?.trim() || undefined,
    customPrice: true,
  },
];

// ---- bundled catalog ----
interface CatalogFile {
  source: string;
  providers: Record<string, CatalogModel[]>;
}
let file: CatalogFile | undefined;
function catalogFile(): CatalogFile {
  file ??= JSON.parse(readFileSync(new URL("./models.json", import.meta.url), "utf8")) as CatalogFile;
  return file;
}
/** Where the bundled model data came from ("@earendil-works/pi-ai@1.10.0"). */
export const catalogSource = (): string => catalogFile().source;

const byId = new Map(PROVIDER_DEFS.map((p) => [p.id, p]));
/** Old dashboard provider ids that map onto a catalog provider. */
export const providerDef = (id: string): ProviderDef | undefined => byId.get(id);

const isFree = (p: ModelPrice | null) => Boolean(p && p.input === 0 && p.output === 0 && !(p.cacheRead ?? 0) && !(p.cacheWrite ?? 0));

/** Marks recommended and free models (recommended first, then the catalog order). */
export function decorate(def: Pick<ProviderDef, "recommended">, models: CatalogModel[]): CatalogModel[] {
  const rec = def.recommended;
  const out = models.map((m) => {
    const tag = rec?.main === m.id ? "main" : rec?.fast === m.id ? "fast" : undefined;
    const { recommended: _r, free: _f, ...rest } = m;
    return { ...rest, ...(isFree(m.price) && { free: true }), ...(tag && { recommended: tag as "main" | "fast" }) };
  });
  const rank = (m: CatalogModel) => (m.recommended === "main" ? 0 : m.recommended === "fast" ? 1 : 2);
  return out.map((m, i) => [m, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([m]) => m);
}

/** The bundled models for a provider (recommended first). */
export function catalogModels(provider: string): CatalogModel[] {
  const def = byId.get(provider);
  return def ? decorate(def, catalogFile().providers[provider] ?? []) : [];
}

/** Everything the Models page needs (GET /api/models/catalog). */
export function catalogProviders(): ProviderEntry[] {
  return PROVIDER_DEFS.map((d) => ({
    id: d.id,
    label: d.label,
    group: d.group,
    blurb: d.blurb,
    ...(d.keyUrl && { keyUrl: d.keyUrl }),
    ...(d.keyPattern && { keyPattern: d.keyPattern }),
    fields: d.fields,
    accountModels: d.accountModels,
    recommended: d.recommended,
    models: catalogModels(d.id),
    features: d.features,
    ...(d.signIn && { signIn: d.signIn }),
    ...(d.planUsage && { planUsage: true }),
  }));
}

/** Bedrock cross-region inference profile prefixes ("global.anthropic.claude-opus-5-5", "eu.amazon.nova-pro-v1:0"). */
export const BEDROCK_PROFILE_PREFIX = /^(?:global|us-gov|us|eu|apac|au|jp|in|ca)\./;

/** A Bedrock id without its region prefix; a bare Claude id ("claude-opus-5-5") gets its "anthropic." vendor. */
export function bedrockBaseId(id: string): string {
  const base = id.replace(BEDROCK_PROFILE_PREFIX, "");
  return base.startsWith("claude-") ? `anthropic.${base}` : base;
}

/**
 * A catalog model by id. Bedrock ids also match without (or with a different) region prefix, for any
 * vendor: the exact id first, then the base model, then another profile of the same base model.
 */
export function findCatalogModel(provider: string, id: string, list?: CatalogModel[]): CatalogModel | undefined {
  const models = list ?? catalogFile().providers[provider] ?? [];
  const hit = models.find((m) => m.id === id);
  if (hit || provider !== "bedrock") return hit;
  const base = bedrockBaseId(id);
  return models.find((m) => m.id === base) ?? models.find((m) => bedrockBaseId(m.id) === base);
}

/** List price of a model on a provider, from an account list first, then the bundled catalog. */
export function catalogPrice(provider: string, id: string, account?: CatalogModel[]): ModelPrice | null {
  return (account && findCatalogModel(provider, id, account)?.price) ?? findCatalogModel(provider, id)?.price ?? null;
}

/** Key format check (no network): does this key look like it belongs to another provider? */
export function keyHint(provider: string, apiKey: string): { matches: boolean; likelyProvider?: string } {
  const key = apiKey.trim();
  if (!key) return { matches: true };
  const prefixes = PROVIDER_DEFS.flatMap((d) => (d.keyPrefixes ?? []).map((p) => ({ p, id: d.id }))).sort((a, b) => b.p.length - a.p.length);
  const found = prefixes.find(({ p }) => key.startsWith(p));
  // Google AI Studio keys (AIza…) also work on Vertex AI.
  const sameFamily = (a: string, b: string) => a === b || (["google", "vertex"].includes(a) && ["google", "vertex"].includes(b));
  if (found && !sameFamily(found.id, provider)) {
    // A generic "sk-" key can't be told apart; only distinctive prefixes count.
    return { matches: false, likelyProvider: found.id };
  }
  const def = byId.get(provider);
  if (def?.keyPattern && !found && !new RegExp(def.keyPattern).test(key) && def.keyPrefixes?.length) {
    // Wrong shape for this provider, but no other provider claims it either.
    return { matches: false };
  }
  return { matches: true };
}

/** Cost in USD of one call at a price (cache reads/writes at their own rates when known; 1 h writes at 2× input). */
export function priceCost(
  price: ModelPrice,
  u: { input: number; output: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number },
): number {
  const cacheRead = u.cacheRead ?? 0;
  const cacheWrite = u.cacheWrite ?? 0;
  const oneHour = Math.min(u.cacheWrite1h ?? 0, cacheWrite);
  const writeRate = price.cacheWrite ?? price.input * 1.25;
  return (
    (u.input * price.input +
      cacheRead * (price.cacheRead ?? price.input) +
      (cacheWrite - oneHour) * writeRate +
      oneHour * price.input * 2 +
      u.output * price.output) /
    1_000_000
  );
}
