import { z } from "zod";

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(20, "Get one from @BotFather"),
  /** Your private chat id. Leave unset on first run: the bot will tell you your id. */
  TELEGRAM_ALLOWED_CHAT_ID: z.coerce.number().int().optional(),
  DATABASE_URL: z.string().url(),
  PORT: z.coerce.number().int().default(8080),
  /** Guardrail: max estimated Claude spend per local day. */
  DAILY_LLM_BUDGET_USD: z.coerce.number().positive().default(2),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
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
