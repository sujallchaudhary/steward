/**
 * DEV-ONLY fixtures for /api/models/* so the Models screens can be built and screenshotted before
 * the server routes exist. Loaded only when the dashboard is built with VITE_MOCK_MODELS=1
 * (vite.config.ts defines __MOCK_MODELS__; a normal build drops the import in lib/api.ts and this
 * file never ships). State lives in memory and resets on reload.
 *
 * Scenarios: Anthropic selected and healthy; OpenRouter with 70+ account models (some free);
 * Google with a quota error whose check falls back to Gemini 3.8 Flash; OpenAI with a rejected key
 * (no fallback); Groq; Ollama (local, unknown prices). Keys containing "bad" are rejected on connect;
 * a key that matches another provider's format gets a 422 with suggestedProvider.
 *
 * localStorage.mockModels = "empty" starts with no connections (fresh install).
 *
 * To remove: delete this file, the __MOCK_MODELS__ branch in lib/api.ts, src/env.d.ts and the
 * `define` line in vite.config.ts.
 */
import { ApiError, type CatalogModel, type CheckResult, type DecisionChoice, type FieldSpec, type ModelConnection, type ModelSelection, type ProviderEntry } from "./api.ts";

const key = (placeholder: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({ key: "apiKey", label: "API key", type: "secret", required: true, placeholder, ...extra });
const m = (id: string, name: string, input: number | null, output: number | null, o: Partial<CatalogModel> = {}): CatalogModel => ({
  id,
  name,
  input: ["text", "image"],
  reasoning: true,
  contextWindow: 200_000,
  maxOutput: 64_000,
  price: input === null || output === null ? null : { input, output },
  ...o,
});
const txt = { input: ["text"] as CatalogModel["input"] };
const noThink = { reasoning: false };
const feat = (o: Partial<ProviderEntry["features"]> = {}) => ({ caching: false, webSearch: false, vision: true, ...o });

const CATALOG: ProviderEntry[] = [
  {
    id: "anthropic",
    label: "Anthropic (Claude)",
    group: "popular",
    blurb: "Claude Opus, Sonnet and Haiku. Best results in Steward: prompt caching and web research.",
    keyUrl: "https://console.anthropic.com/settings/keys",
    keyPattern: "^sk-ant-",
    fields: [key("sk-ant-…")],
    accountModels: true,
    recommended: { main: "claude-opus-5-5", fast: "claude-haiku-5-5" },
    models: [
      m("claude-opus-5-5", "Claude Opus 5.5", 4, 20, { recommended: "main", maxOutput: 128_000, price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } }),
      m("claude-sonnet-5-5", "Claude Sonnet 5.5", 2, 10, { price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } }),
      m("claude-haiku-5-5", "Claude Haiku 5.5", 0.1, 0.5, { recommended: "fast", price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } }),
    ],
    features: feat({ caching: true, webSearch: true }),
  },
  {
    id: "openai",
    label: "OpenAI",
    group: "popular",
    blurb: "GPT-6.2 Sol, Astra and the small Luna models.",
    keyUrl: "https://platform.openai.com/api-keys",
    keyPattern: "^sk-(?!ant-|or-)(proj-)?[A-Za-z0-9_-]{20,}",
    fields: [
      key("sk-proj-…"),
      {
        key: "region",
        label: "API region",
        type: "select",
        required: false,
        help: "The region of your OpenAI API project. Leave Global without a regional restriction.",
        options: [
          { value: "global", label: "Global" },
          { value: "eu", label: "Europe (EEA + Switzerland)" },
        ],
      },
    ],
    accountModels: true,
    recommended: { main: "gpt-6.2-sol", fast: "gpt-6-luna" },
    models: [
      m("gpt-6.2-sol", "GPT-6.2 Sol", 2.5, 15, { recommended: "main", contextWindow: 400_000 }),
      m("gpt-6.2-astra", "GPT-6.2 Astra", 12, 60, { contextWindow: 400_000 }),
      m("gpt-6.1-sol", "GPT-6.1 Sol", 2, 12, { contextWindow: 400_000 }),
      m("gpt-6-luna", "GPT-6 Luna", 0.15, 0.6, { recommended: "fast", contextWindow: 400_000 }),
      m("gpt-6-luna-nano", "GPT-6 Luna Nano", 0.04, 0.16, { ...noThink, contextWindow: 400_000 }),
    ],
    features: feat(),
  },
  {
    id: "google",
    label: "Google Gemini",
    group: "popular",
    blurb: "Gemini 4 Hydrogen and Flash. Generous free tier in AI Studio.",
    keyUrl: "https://aistudio.google.com/api-keys",
    keyPattern: "^AIza[0-9A-Za-z_-]{30,}",
    fields: [key("AIza…")],
    accountModels: true,
    recommended: { main: "gemini-4-hydrogen", fast: "gemini-3.8-flash" },
    models: [
      m("gemini-4-hydrogen", "Gemini 4 Hydrogen", 1.25, 10, { recommended: "main", contextWindow: 1_048_576 }),
      m("gemini-4-carbon", "Gemini 4 Carbon", 3, 18, { contextWindow: 1_048_576 }),
      m("gemini-3.8-flash", "Gemini 3.8 Flash", 0.3, 2.5, { recommended: "fast", contextWindow: 1_048_576 }),
      m("gemini-3.8-flash-lite", "Gemini 3.8 Flash-Lite", 0.075, 0.3, { ...noThink, contextWindow: 1_048_576 }),
    ],
    features: feat(),
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    group: "popular",
    blurb: "Hundreds of models from every lab with one key and one bill.",
    keyUrl: "https://openrouter.ai/settings/keys",
    keyPattern: "^sk-or-",
    fields: [key("sk-or-v1-…")],
    accountModels: true,
    recommended: { main: "openai/gpt-6.1-sol", fast: "google/gemini-3.8-flash" },
    models: [],
    features: feat(),
  },
  {
    id: "bedrock",
    label: "Amazon Bedrock",
    group: "popular",
    blurb: "Claude, GPT-OSS, Llama, Nova, Mistral, DeepSeek and more on your AWS account, with one Bedrock API key.",
    keyUrl: "https://console.aws.amazon.com/bedrock/home#/api-keys",
    fields: [
      {
        key: "region",
        label: "AWS region",
        type: "text",
        required: true,
        placeholder: "us-east-1",
        options: ["us-east-1", "us-west-2", "eu-central-1", "eu-west-1", "ap-northeast-1", "ap-southeast-2"].map((r) => ({ value: r, label: r })),
      },
      key("ABSK…", { label: "Bedrock API key", help: "Create a long-term key in the Bedrock console (API keys). Short-term keys expire within hours." }),
    ],
    accountModels: true,
    recommended: { main: "global.anthropic.claude-opus-5-5", fast: "global.anthropic.claude-haiku-5-5" },
    models: [
      m("global.anthropic.claude-opus-5-5", "Claude Opus 5.5 (Global)", 4, 20, { recommended: "main" }),
      m("global.anthropic.claude-haiku-5-5", "Claude Haiku 5.5 (Global)", 0.1, 0.5, { recommended: "fast" }),
      m("global.anthropic.claude-sonnet-5-5", "Claude Sonnet 5.5 (Global)", 2, 10),
      m("openai.gpt-oss-120b-1:0", "gpt-oss-120b", 0.15, 0.6, txt),
      m("us.amazon.nova-pro-v1:0", "Nova Pro (US)", 0.8, 3.2),
      m("us.meta.llama4-maverick-17b-instruct-v1:0", "Llama 4 Maverick 17B Instruct (US)", 0.24, 0.97),
    ],
    features: feat({ caching: true }),
  },
  {
    id: "groq",
    label: "Groq",
    group: "more",
    blurb: "Very fast open models on Groq's LPUs. Good for quick decisions.",
    keyUrl: "https://console.groq.com/keys",
    keyPattern: "^gsk_",
    fields: [key("gsk_…")],
    accountModels: true,
    recommended: { main: "openai/gpt-oss-240b", fast: "llama-4.1-8b-instant" },
    models: [
      m("openai/gpt-oss-240b", "GPT-OSS 240B", 0.15, 0.75, { ...txt, recommended: "main", contextWindow: 131_072 }),
      m("moonshotai/kimi-k3", "Kimi K3", 1, 3, { ...txt, contextWindow: 262_144 }),
      m("llama-4.1-70b-versatile", "Llama 4.1 70B", 0.59, 0.79, { ...txt, ...noThink, contextWindow: 131_072 }),
      m("llama-4.1-8b-instant", "Llama 4.1 8B Instant", 0.05, 0.08, { ...txt, ...noThink, recommended: "fast", contextWindow: 131_072 }),
      m("qwen/qwen4-32b", "Qwen 4 32B", 0.29, 0.59, { ...txt, contextWindow: 131_072 }),
    ],
    features: feat({ vision: false }),
  },
  ...(
    [
      ["deepseek", "DeepSeek", "DeepSeek V4 chat and reasoner at low prices.", "https://platform.deepseek.com/api_keys", "^sk-[a-f0-9]{32}$", [m("deepseek-v4", "DeepSeek V4", 0.27, 1.1, { ...txt, recommended: "main", contextWindow: 128_000 }), m("deepseek-v4-flash", "DeepSeek V4 Flash", 0.07, 0.28, { ...txt, ...noThink, recommended: "fast", contextWindow: 128_000 })]],
      ["mistral", "Mistral", "Mistral Large and Small, hosted in the EU.", "https://console.mistral.ai/api-keys", undefined, [m("mistral-large-3", "Mistral Large 3", 2, 6, { recommended: "main", contextWindow: 256_000 }), m("mistral-small-4", "Mistral Small 4", 0.1, 0.3, { recommended: "fast", contextWindow: 128_000 })]],
      ["xai", "xAI", "Grok 5 and Grok 5 Mini.", "https://console.x.ai", "^xai-", [m("grok-5", "Grok 5", 3, 15, { recommended: "main", contextWindow: 256_000 }), m("grok-5-mini", "Grok 5 Mini", 0.3, 0.5, { recommended: "fast", contextWindow: 256_000 })]],
      ["together", "Together AI", "Open models (Llama, Qwen, DeepSeek) on Together's cloud.", "https://api.together.ai/settings/api-keys", undefined, [m("meta-llama/Llama-5-70B-Instruct", "Llama 5 70B", 0.88, 0.88, { ...txt, ...noThink, recommended: "main" }), m("Qwen/Qwen4-8B", "Qwen 4 8B", 0.06, 0.06, { ...txt, recommended: "fast" })]],
      ["fireworks", "Fireworks AI", "Fast inference for open models.", "https://fireworks.ai/account/api-keys", "^fw_", [m("accounts/fireworks/models/kimi-k3", "Kimi K3", 1, 3, { ...txt, recommended: "main" }), m("accounts/fireworks/models/llama-v4p1-8b", "Llama 4.1 8B", 0.1, 0.1, { ...txt, ...noThink, recommended: "fast" })]],
      ["cerebras", "Cerebras", "The fastest tokens per second for open models.", "https://cloud.cerebras.ai", "^csk-", [m("gpt-oss-240b", "GPT-OSS 240B", 0.25, 0.69, { ...txt, recommended: "main" }), m("llama-4.1-8b", "Llama 4.1 8B", 0.1, 0.1, { ...txt, ...noThink, recommended: "fast" })]],
      ["moonshot", "Moonshot AI", "Kimi K3 with long context.", "https://platform.moonshot.ai/console/api-keys", undefined, [m("kimi-k3", "Kimi K3", 0.6, 2.5, { ...txt, recommended: "main", contextWindow: 262_144 })]],
      ["zai", "Z.AI", "GLM 5.3 models.", "https://z.ai/manage-apikey/apikey-list", undefined, [m("glm-5.3", "GLM 5.3", 0.6, 2.2, { ...txt, recommended: "main" }), m("glm-5.3-air", "GLM 5.3 Air", 0.2, 1.1, { ...txt, recommended: "fast" })]],
      ["nvidia", "NVIDIA", "NVIDIA-hosted open models (build.nvidia.com).", "https://build.nvidia.com/settings/api-keys", "^nvapi-", [m("nvidia/nemotron-ultra-300b", "Nemotron Ultra 300B", null, null, { ...txt, recommended: "main", free: true })]],
      ["huggingface", "Hugging Face", "Inference Providers for thousands of open models.", "https://huggingface.co/settings/tokens", "^hf_", [m("Qwen/Qwen4-72B-Instruct", "Qwen 4 72B", 0.9, 0.9, { ...txt, recommended: "main" })]],
      ["vercel", "Vercel AI Gateway", "One key for many providers, with Vercel's billing.", "https://vercel.com/dashboard/ai-gateway", undefined, [m("anthropic/claude-sonnet-5-5", "Claude Sonnet 5.5", 2, 10, { recommended: "main" }), m("google/gemini-3.8-flash", "Gemini 3.8 Flash", 0.3, 2.5, { recommended: "fast" })]],
    ] as Array<[string, string, string, string, string | undefined, CatalogModel[]]>
  ).map(([id, label, blurb, keyUrl, keyPattern, models]): ProviderEntry => ({
    id,
    label,
    group: "more",
    blurb,
    keyUrl,
    keyPattern,
    fields: [key("Paste your key")],
    accountModels: true,
    recommended: { main: models[0]!.id, fast: (models.find((x) => x.recommended === "fast") ?? models[0]!).id },
    models,
    features: feat({ vision: models.some((x) => x.input.includes("image")) }),
  })),
  {
    id: "azure",
    label: "Azure OpenAI",
    group: "more",
    blurb: "OpenAI models deployed in your Azure subscription.",
    keyUrl: "https://portal.azure.com",
    fields: [
      { key: "endpoint", label: "Endpoint", type: "url", required: true, placeholder: "https://my-resource.openai.azure.com" },
      { key: "deployment", label: "Deployment name", type: "text", required: true, placeholder: "gpt-6-1-sol" },
      key("Azure key"),
    ],
    accountModels: false,
    recommended: null,
    models: [],
    features: feat(),
  },
  {
    id: "ollama",
    label: "Ollama",
    group: "local",
    blurb: "Models running on your own computer. Free, private, slower.",
    fields: [{ key: "baseUrl", label: "Server address", type: "url", required: true, placeholder: "http://localhost:11434/v1", help: "From Docker: http://host.docker.internal:11434/v1" }],
    accountModels: true,
    recommended: null,
    models: [],
    features: feat({ vision: false }),
  },
  {
    id: "openai-compatible",
    label: "OpenAI-compatible server",
    group: "local",
    blurb: "LM Studio, vLLM, llama.cpp or any server that speaks the OpenAI API.",
    fields: [
      { key: "baseUrl", label: "Server address", type: "url", required: true, placeholder: "http://localhost:1234/v1" },
      key("Optional", { required: false, help: "Only if your server asks for one." }),
    ],
    accountModels: true,
    recommended: null,
    models: [],
    features: feat({ vision: false }),
  },
];

/** OpenRouter's account list: 70+ models across labs, priced from OpenRouter's API, some free. */
function openRouterModels(): CatalogModel[] {
  const labs: Array<[string, string, Array<[string, string, number, number, Partial<CatalogModel>?]>]> = [
    ["anthropic", "Anthropic", [["claude-opus-5-5", "Claude Opus 5.5", 4, 20], ["claude-sonnet-5-5", "Claude Sonnet 5.5", 2, 10], ["claude-haiku-5-5", "Claude Haiku 5.5", 0.1, 0.5], ["claude-opus-5", "Claude Opus 5", 5, 25], ["claude-sonnet-5", "Claude Sonnet 5", 3, 15]]],
    ["openai", "OpenAI", [["gpt-6.2-sol", "GPT-6.2 Sol", 2.75, 16.5], ["gpt-6.1-sol", "GPT-6.1 Sol", 2, 12, { recommended: "main" }], ["gpt-6.2-astra", "GPT-6.2 Astra", 12, 60], ["gpt-6-luna", "GPT-6 Luna", 0.15, 0.6], ["gpt-6-luna-nano", "GPT-6 Luna Nano", 0.04, 0.16], ["gpt-oss-240b", "GPT-OSS 240B", 0.08, 0.35, txt], ["gpt-oss-240b:free", "GPT-OSS 240B (free)", 0, 0, { ...txt, free: true }]]],
    ["google", "Google", [["gemini-4-hydrogen", "Gemini 4 Hydrogen", 1.25, 10], ["gemini-4-carbon", "Gemini 4 Carbon", 3, 18], ["gemini-3.8-flash", "Gemini 3.8 Flash", 0.3, 2.5, { recommended: "fast" }], ["gemini-3.8-flash-lite", "Gemini 3.8 Flash-Lite", 0.075, 0.3, noThink], ["gemma-5-27b-it", "Gemma 5 27B", 0.09, 0.17, noThink], ["gemma-5-27b-it:free", "Gemma 5 27B (free)", 0, 0, { ...noThink, free: true }]]],
    ["x-ai", "xAI", [["grok-5", "Grok 5", 3, 15], ["grok-5-mini", "Grok 5 Mini", 0.3, 0.5], ["grok-5-fast", "Grok 5 Fast", 0.2, 0.5]]],
    ["meta-llama", "Meta", [["llama-5-405b-instruct", "Llama 5 405B", 0.8, 0.8, { ...txt, ...noThink }], ["llama-5-70b-instruct", "Llama 5 70B", 0.12, 0.3, { ...txt, ...noThink }], ["llama-5-8b-instruct", "Llama 5 8B", 0.02, 0.05, { ...txt, ...noThink }], ["llama-5-70b-instruct:free", "Llama 5 70B (free)", 0, 0, { ...txt, ...noThink, free: true }], ["llama-guard-5", "Llama Guard 5", 0.02, 0.06, { ...txt, ...noThink }]]],
    ["deepseek", "DeepSeek", [["deepseek-v4", "DeepSeek V4", 0.27, 1.1, txt], ["deepseek-v4-flash", "DeepSeek V4 Flash", 0.07, 0.28, txt], ["deepseek-r3", "DeepSeek R3", 0.5, 2.15, txt], ["deepseek-v4:free", "DeepSeek V4 (free)", 0, 0, { ...txt, free: true }]]],
    ["qwen", "Qwen", [["qwen-4-max", "Qwen 4 Max", 1.2, 6], ["qwen-4-plus", "Qwen 4 Plus", 0.4, 1.2], ["qwen-4-turbo", "Qwen 4 Turbo", 0.05, 0.2], ["qwen4-235b-a22b", "Qwen 4 235B A22B", 0.13, 0.6, txt], ["qwen4-32b", "Qwen 4 32B", 0.1, 0.3, txt], ["qwen4-coder", "Qwen 4 Coder", 0.22, 0.95, txt], ["qwen4-vl-72b", "Qwen 4 VL 72B", 0.25, 0.75]]],
    ["mistralai", "Mistral", [["mistral-large-3", "Mistral Large 3", 2, 6], ["mistral-medium-4", "Mistral Medium 4", 0.4, 2], ["mistral-small-4", "Mistral Small 4", 0.1, 0.3], ["codestral-3", "Codestral 3", 0.3, 0.9, txt], ["ministral-8b-2", "Ministral 8B", 0.1, 0.1, { ...txt, ...noThink }], ["mistral-small-4:free", "Mistral Small 4 (free)", 0, 0, { free: true }]]],
    ["moonshotai", "Moonshot", [["kimi-k3", "Kimi K3", 0.6, 2.5, txt], ["kimi-k3-thinking", "Kimi K3 Thinking", 0.6, 2.5, txt]]],
    ["z-ai", "Z.AI", [["glm-5.3", "GLM 5.3", 0.6, 2.2, txt], ["glm-5.3-air", "GLM 5.3 Air", 0.2, 1.1, txt], ["glm-5.3v", "GLM 5.3V", 0.6, 1.8]]],
    ["minimax", "MiniMax", [["minimax-m3", "MiniMax M3", 0.3, 1.2, txt], ["minimax-m3-mini", "MiniMax M3 Mini", 0.1, 0.4, txt]]],
    ["nvidia", "NVIDIA", [["nemotron-ultra-300b", "Nemotron Ultra 300B", 0.6, 1.8, txt], ["nemotron-nano-12b", "Nemotron Nano 12B", 0.04, 0.12, txt]]],
    ["cohere", "Cohere", [["command-a-2", "Command A 2", 2.5, 10, { ...txt, ...noThink }], ["command-r7b-2", "Command R7B 2", 0.04, 0.15, { ...txt, ...noThink }]]],
    ["microsoft", "Microsoft", [["phi-5", "Phi 5", 0.07, 0.14, txt], ["phi-5-mini", "Phi 5 Mini", 0.03, 0.06, { ...txt, ...noThink }]]],
    ["amazon", "Amazon", [["nova-3-pro", "Nova 3 Pro", 0.8, 3.2], ["nova-3-lite", "Nova 3 Lite", 0.06, 0.24], ["nova-3-micro", "Nova 3 Micro", 0.035, 0.14, { ...txt, ...noThink }]]],
    ["perplexity", "Perplexity", [["sonar-pro-2", "Sonar Pro 2", 3, 15, noThink], ["sonar-2", "Sonar 2", 1, 1, noThink]]],
    ["inception", "Inception", [["mercury-2", "Mercury 2", 0.25, 1, { ...txt, ...noThink }]]],
    ["nousresearch", "Nous", [["hermes-5-405b", "Hermes 5 405B", 0.7, 0.8, { ...txt, ...noThink }], ["hermes-5-70b", "Hermes 5 70B", 0.12, 0.3, { ...txt, ...noThink }]]],
    ["openrouter", "OpenRouter", [["auto", "Auto Router", 0, 0, { price: null }]]],
  ];
  return labs.flatMap(([slug, , models]) =>
    models.map(([id, name, input, output, extra]) =>
      m(`${slug}/${id}`, name, input, output, { contextWindow: 131_072 + (id.length % 5) * 65_536, ...extra }),
    ),
  );
}

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const provider = (id: string) => CATALOG.find((p) => p.id === id)!;

let connections: ModelConnection[] = [
  { id: "c-anthropic", provider: "anthropic", label: "Anthropic", status: "ok", checkedAt: ago(4), models: provider("anthropic").models, modelsSource: "account", fields: {}, hasKey: true, lockedByEnv: false },
  { id: "c-openrouter", provider: "openrouter", label: "OpenRouter", status: "ok", checkedAt: ago(90), models: openRouterModels(), modelsSource: "account", fields: {}, hasKey: true, lockedByEnv: false },
  {
    id: "c-google",
    provider: "google",
    label: "Google Gemini (work)",
    status: "error",
    error: "Google said: 429 RESOURCE_EXHAUSTED: quota exceeded for gemini-4-hydrogen on the free tier",
    checkedAt: ago(30),
    models: provider("google").models,
    modelsSource: "account",
    fields: {},
    hasKey: true,
    lockedByEnv: false,
  },
  { id: "c-groq", provider: "groq", label: "Groq", status: "ok", checkedAt: ago(200), models: provider("groq").models, modelsSource: "account", fields: {}, hasKey: true, lockedByEnv: false },
  {
    id: "c-openai",
    provider: "openai",
    label: "OpenAI",
    status: "error",
    error: "OpenAI said: 401 Incorrect API key provided: sk-proj-****abcd",
    checkedAt: ago(600),
    models: provider("openai").models,
    modelsSource: "catalog",
    fields: { region: "global" },
    hasKey: true,
    lockedByEnv: true,
  },
  {
    id: "c-ollama",
    provider: "ollama",
    label: "Ollama",
    status: "unchecked",
    models: [
      m("llama5:8b", "llama5:8b", null, null, { ...txt, ...noThink, contextWindow: 131_072, maxOutput: null }),
      m("qwen4:14b", "qwen4:14b", null, null, { ...txt, contextWindow: 40_960, maxOutput: null }),
      m("gemma5:12b", "gemma5:12b", null, null, { contextWindow: 131_072, maxOutput: null, reasoning: false }),
    ],
    modelsSource: "account",
    fields: { baseUrl: "http://host.docker.internal:11434/v1" },
    hasKey: false,
    lockedByEnv: false,
  },
];
let selection: ModelSelection | null = { connectionId: "c-anthropic", model: "claude-opus-5-5", fastModel: "claude-haiku-5-5" };
// localStorage.mockModels = "empty" starts a fresh install (no connections) to see onboarding.
if (typeof localStorage !== "undefined" && localStorage.getItem("mockModels") === "empty") {
  connections = [];
  selection = null;
}
let decisions: DecisionChoice = { source: "auto", naceConfigured: true, active: "Nace Drex" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fail = (status: number, error: string, extra: Record<string, unknown> = {}): never => {
  throw new ApiError(status, error, { error, ...extra });
};
const conn = (id: string) => connections.find((c) => c.id === id) ?? fail(404, "No such connection");
const likely = (apiKey: string, except?: string) => CATALOG.find((p) => p.id !== except && p.keyPattern && new RegExp(p.keyPattern).test(apiKey));

function runCheck(c: ModelConnection, model: string): CheckResult {
  if (c.provider === "openai") return { ok: false, error: c.error ?? "OpenAI said: 401 Incorrect API key provided" };
  if (c.status === "error" && c.provider === "google" && model !== "gemini-3.8-flash") return { ok: false, error: c.error, fallback: { model: "gemini-3.8-flash", name: "Gemini 3.8 Flash" } };
  return { ok: true };
}

export async function mockModelsRequest<T>(method: string, path: string, body: unknown): Promise<T> {
  const b = (body ?? {}) as Record<string, unknown>;
  const url = path.replace(/\?.*$/, "");
  await sleep(150);
  const out = await route(method, url, b);
  return structuredClone(out) as T;
}

async function route(method: string, path: string, b: Record<string, unknown>): Promise<unknown> {
  if (method === "GET" && path === "/api/models/catalog") return { providers: CATALOG };
  if (method === "GET" && path === "/api/models") return { connections, selection, decisions };
  if (method === "POST" && path === "/api/models/key-hint") {
    const p = provider(String(b.provider));
    const k = String(b.apiKey ?? "");
    const own = p?.keyPattern ? new RegExp(p.keyPattern).test(k) : true;
    const other = likely(k, p?.id);
    return own ? { matches: true } : { matches: false, likelyProvider: other?.id };
  }
  if (method === "POST" && path === "/api/models/connections") {
    const p = CATALOG.find((x) => x.id === b.provider) ?? fail(422, "Unknown provider");
    const fields = (b.fields ?? {}) as Record<string, string>;
    for (const f of p.fields) if (f.required && !fields[f.key]?.trim()) fail(422, `${f.label} is required`);
    await sleep(900);
    const k = fields.apiKey ?? "";
    const other = likely(k, p.id);
    if (k && p.keyPattern && !new RegExp(p.keyPattern).test(k) && other) fail(422, `That looks like a ${other.label} key, not a ${p.label} key.`, { suggestedProvider: other.id });
    if (/bad/i.test(k)) fail(422, `${p.label} said: 401 invalid x-api-key`);
    const models = p.id === "openrouter" ? openRouterModels() : p.models.length ? p.models : [m("local-model", "local-model", null, null, { ...txt, reasoning: false })];
    const n = connections.filter((c) => c.provider === p.id).length;
    const c: ModelConnection = {
      id: `c-${p.id}-${Date.now().toString(36)}`,
      provider: p.id,
      label: String(b.label ?? "") || (n ? `${p.label.replace(/ \(.*\)$/, "")} ${n + 1}` : p.label.replace(/ \(.*\)$/, "")),
      status: "ok",
      checkedAt: new Date().toISOString(),
      models,
      modelsSource: p.accountModels ? "account" : "catalog",
      fields: Object.fromEntries(Object.entries(fields).filter(([k2]) => p.fields.find((f) => f.key === k2)?.type !== "secret")),
      hasKey: Boolean(k),
      lockedByEnv: false,
    };
    connections = [...connections, c];
    return c;
  }
  let mm = /^\/api\/models\/connections\/([^/]+)\/reload$/.exec(path);
  if (method === "POST" && mm) {
    const c = conn(decodeURIComponent(mm[1]!));
    await sleep(800);
    if (c.status === "error") fail(422, c.error ?? "Reload failed");
    c.checkedAt = new Date().toISOString();
    return c;
  }
  mm = /^\/api\/models\/connections\/([^/]+)$/.exec(path);
  if (mm) {
    const c = conn(decodeURIComponent(mm[1]!));
    if (method === "PATCH") {
      if (c.lockedByEnv) fail(409, "Set in the server environment");
      if (typeof b.label === "string" && b.label.trim()) c.label = b.label.trim();
      const fields = (b.fields ?? {}) as Record<string, string>;
      const p = provider(c.provider);
      for (const [k, v] of Object.entries(fields)) {
        if (p.fields.find((f) => f.key === k)?.type === "secret") {
          if (v.trim()) {
            if (/bad/i.test(v)) fail(422, `${p.label} said: 401 invalid x-api-key`);
            c.hasKey = true;
            c.status = "ok";
            c.error = undefined;
          }
        } else c.fields[k] = v;
      }
      await sleep(500);
      return c;
    }
    if (method === "DELETE") {
      if (selection?.connectionId === c.id && connections.length > 1) fail(409, "This connection runs your chat model. Choose a model from another connection first.");
      connections = connections.filter((x) => x.id !== c.id);
      if (selection?.connectionId === c.id) selection = null;
      return { ok: true };
    }
  }
  if (method === "POST" && path === "/api/models/select") {
    const c = conn(String(b.connectionId));
    const model = String(b.model);
    const p = provider(c.provider);
    const fastModel = String(b.fastModel ?? "") || p?.recommended?.fast || model;
    selection = { connectionId: c.id, model, fastModel };
    await sleep(c.provider === "ollama" ? 4000 : 1800);
    return { ...runCheck(c, model), selection };
  }
  if (method === "POST" && path === "/api/models/check") {
    if (!selection) fail(409, "No model selected");
    await sleep(1200);
    return runCheck(conn(selection!.connectionId), selection!.model);
  }
  if (method === "POST" && path === "/api/models/decisions") {
    await sleep(900);
    const source = b.source as DecisionChoice["source"];
    if (source === "nace" && !decisions.naceConfigured) fail(422, "Add a Nace key under Connectors first.");
    if (source === "model") {
      const c = conn(String(b.connectionId));
      if (c.status === "error") fail(422, c.error ?? "The decision check failed");
      const name = c.models.find((x) => x.id === b.model)?.name ?? String(b.model);
      decisions = { source, connectionId: c.id, model: String(b.model), naceConfigured: decisions.naceConfigured, active: `${provider(c.provider).label.replace(/ \(.*\)$/, "")} · ${name}` };
    } else {
      const sel = selection ? conn(selection.connectionId) : undefined;
      const fastName = sel && selection ? (sel.models.find((x) => x.id === selection!.fastModel)?.name ?? selection.fastModel) : "the fast model";
      decisions = { source, naceConfigured: decisions.naceConfigured, active: source === "nace" || decisions.naceConfigured ? "Nace Drex" : `${sel?.label ?? "Main connection"} · ${fastName}` };
    }
    return decisions;
  }
  return fail(404, `Mock: no route for ${method} ${path}`);
}
