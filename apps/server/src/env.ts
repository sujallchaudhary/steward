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
  /**
   * Optional: fix Steward's address (login links, OAuth redirects). Usually unset: the address is
   * detected from the browser (public-url.ts), and a localhost value only serves as a fallback.
   * The default stays for older callers; `PUBLIC_URL_SET` says whether it was really set.
   */
  PUBLIC_URL: z.string().url().default("http://localhost:8080"),
  PORT: z.coerce.number().int().default(8080),
  /** The host port the installer's compose publishes (its .env reaches the container): the localhost fallback uses it. */
  STEWARD_PORT: z.coerce.number().int().min(1).max(65535).optional().catch(undefined),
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

export type Env = z.infer<typeof schema> & {
  /** PUBLIC_URL was set in the environment (not the default). */
  PUBLIC_URL_SET?: boolean;
};

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ""));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${issues}\nSee .env.example.`);
  }
  return { ...parsed.data, PUBLIC_URL_SET: cleaned.PUBLIC_URL !== undefined };
}

/**
 * The address to fall back to before Steward has seen the browser's: PUBLIC_URL when set, else this
 * machine on the published port (http://localhost:8080 by default).
 */
export function fallbackPublicUrl(env: Pick<Env, "PUBLIC_URL" | "PUBLIC_URL_SET" | "PORT" | "STEWARD_PORT">): string {
  return env.PUBLIC_URL_SET ? env.PUBLIC_URL : `http://localhost:${env.STEWARD_PORT ?? env.PORT}`;
}
