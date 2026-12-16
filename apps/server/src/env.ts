import { z } from "zod";

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(20, "Get one from @BotFather"),
  /** Your private chat id. Leave unset on first run: the bot will tell you your id. */
  TELEGRAM_ALLOWED_CHAT_ID: z.coerce.number().int().optional(),
  DATABASE_URL: z.string().url(),
  PORT: z.coerce.number().int().default(8080),
  /** Guardrail: max estimated Claude spend per local day. */
  DAILY_LLM_BUDGET_USD: z.coerce.number().positive().default(2),
  /** Guardrail: separate allowance for background work (observer, rituals), inside the daily cap. */
  PROACTIVE_DAILY_BUDGET_USD: z.coerce.number().positive().default(0.5),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
  /** Encrypts connector credentials and signs sessions. Generate with: openssl rand -base64 32 */
  APP_SECRET: z.string().min(32, "APP_SECRET must be at least 32 characters (openssl rand -base64 32)"),
  /** Where the dashboard is reachable (login links, OAuth redirects). */
  PUBLIC_URL: z.string().url().default("http://localhost:8080"),
  /** Google OAuth client (type "Web application"); redirect URI = PUBLIC_URL + /connectors/google/callback */
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /** Where Claude runs: "anthropic" (Claude API, ANTHROPIC_API_KEY) or "bedrock" (Amazon Bedrock, AWS credentials). */
  STEWARD_PROVIDER: z.enum(["anthropic", "bedrock"]).default("anthropic"),
  /** Bedrock: region and optional named profile. Credentials come from the usual AWS chain or AWS_BEARER_TOKEN_BEDROCK. */
  AWS_REGION: z.string().optional(),
  AWS_PROFILE: z.string().optional(),
  /** Semantic memory embeddings: bedrock (Titan v2, your AWS account), voyage (VOYAGE_API_KEY), or off. Default: bedrock on Bedrock, voyage if a key is set, else off. */
  EMBEDDINGS_PROVIDER: z.enum(["bedrock", "voyage", "off"]).optional(),
  VOYAGE_API_KEY: z.string().optional(),
  /** Optional: Nace Drex key for fast decisions (can also be set from the Connectors page). */
  NACE_API_KEY: z.string().optional(),
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ""));
  const parsed = schema
    .refine((e) => e.STEWARD_PROVIDER !== "bedrock" || Boolean(e.AWS_REGION ?? cleaned.AWS_DEFAULT_REGION), {
      path: ["AWS_REGION"],
      message: "required when STEWARD_PROVIDER=bedrock (e.g. us-east-1)",
    })
    .safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${issues}\nSee .env.example.`);
  }
  return parsed.data;
}
