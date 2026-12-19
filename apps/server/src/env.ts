import { providerDef } from "@steward/brain";
import { z } from "zod";

/**
 * Bootstrap settings: what the server needs before the dashboard exists.
 * Everything else is managed from the dashboard (see config.ts). The optional variables
 * below still work: if set, they override and lock the matching dashboard field.
 */
const schema = z.object({
  DATABASE_URL: z.string().url(),
  /** Encrypts dashboard-managed credentials and signs sessions. Generate with: openssl rand -base64 32 */
  APP_SECRET: z.string().min(32, "APP_SECRET must be at least 32 characters (openssl rand -base64 32)"),
  /** Where the dashboard is reachable (login links, OAuth redirects). */
  PUBLIC_URL: z.string().url().default("http://localhost:8080"),
  PORT: z.coerce.number().int().default(8080),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),

  // ---- Optional overrides of dashboard settings (Connectors / Settings) ----
  TELEGRAM_BOT_TOKEN: z.string().min(20, "Get one from @BotFather").optional(),
  TELEGRAM_ALLOWED_CHAT_ID: z.coerce.number().int().optional(),
  DAILY_LLM_BUDGET_USD: z.coerce.number().positive().optional(),
  PROACTIVE_DAILY_BUDGET_USD: z.coerce.number().min(0).optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /** Any provider id from the model catalog (packages/brain/src/catalog/providers.ts). */
  STEWARD_PROVIDER: z
    .string()
    .refine((id) => Boolean(providerDef(id)), "expected a provider id from Connectors → Models, like anthropic, bedrock, openai, google, groq, ollama")
    .optional(),
  AWS_REGION: z.string().optional(),
  AWS_PROFILE: z.string().optional(),
  EMBEDDINGS_PROVIDER: z.enum(["auto", "bedrock", "voyage", "openai", "google", "mistral", "cohere", "jina", "fireworks", "ollama", "openai-compatible", "off"]).optional(),
  VOYAGE_API_KEY: z.string().optional(),
  NACE_API_KEY: z.string().optional(),
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ""));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${issues}\nSee .env.example.`);
  }
  return parsed.data;
}
