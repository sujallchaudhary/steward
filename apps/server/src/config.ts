/**
 * Runtime configuration managed from the dashboard.
 *
 * Only bootstrap settings stay in the environment (DATABASE_URL, APP_SECRET, PUBLIC_URL, PORT).
 * Everything else (Telegram, Claude provider and keys, embeddings, Google OAuth client, Nace,
 * spending caps) lives here: encrypted in the `integrations` table with APP_SECRET and applied
 * without a restart (listeners rebuild the affected client).
 *
 * Precedence: an environment variable, if set, wins and the field shows as locked in the
 * dashboard. That keeps existing .env deployments working unchanged.
 */
import { z } from "zod";
import type { IntegrationStore, Provider } from "./integrations/store.ts";

export type FieldType = "text" | "secret" | "select" | "number";
export type FieldValue = string | number;

export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  /** Environment variable that overrides (and locks) this field. */
  env: string;
  /** Extra environment variables read as fallbacks (not shown). */
  envAliases?: string[];
  default?: FieldValue;
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  help?: string;
  /** Only relevant when another field in the section has one of these values. */
  showIf?: { key: string; in: string[] };
  /** Managed by a dedicated flow (e.g. the Telegram chat link), not the generic form. */
  internal?: boolean;
  /** Validation for values entered in the dashboard. */
  schema: z.ZodType<FieldValue>;
}

const str = (max = 400) => z.string().trim().min(1).max(max);
const BEDROCK = { key: "provider", in: ["bedrock"] };

export const SECTIONS = {
  telegram: [
    {
      key: "botToken",
      label: "Bot token",
      type: "secret",
      env: "TELEGRAM_BOT_TOKEN",
      placeholder: "123456789:AA…",
      help: "Create a bot with @BotFather (/newbot) and paste its token.",
      schema: z.string().trim().regex(/^\d{5,}:[A-Za-z0-9_-]{30,}$/, "doesn't look like a bot token from @BotFather"),
    },
    { key: "chatId", label: "Linked chat", type: "number", env: "TELEGRAM_ALLOWED_CHAT_ID", internal: true, schema: z.number().int() },
  ],
  claude: [
    {
      key: "provider",
      label: "Where Claude runs",
      type: "select",
      env: "STEWARD_PROVIDER",
      default: "anthropic",
      options: [
        { value: "anthropic", label: "Claude API (Anthropic)" },
        { value: "bedrock", label: "Amazon Bedrock (your AWS account)" },
      ],
      schema: z.enum(["anthropic", "bedrock"]),
    },
    {
      key: "anthropicApiKey",
      label: "Claude API key",
      type: "secret",
      env: "ANTHROPIC_API_KEY",
      placeholder: "sk-ant-…",
      help: "From the Claude Console. On Bedrock it's optional: only learning recommendations use it (web search).",
      schema: z.string().trim().regex(/^sk-ant-[A-Za-z0-9_-]{20,}$/, "expected a key starting with sk-ant-"),
    },
    {
      key: "awsRegion",
      label: "AWS region",
      type: "text",
      env: "AWS_REGION",
      envAliases: ["AWS_DEFAULT_REGION"],
      placeholder: "us-east-1",
      showIf: BEDROCK,
      schema: z.string().trim().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "expected a region like us-east-1"),
    },
    {
      key: "bedrockApiKey",
      label: "Bedrock API key",
      type: "secret",
      env: "AWS_BEARER_TOKEN_BEDROCK",
      help: "Use a Bedrock API key, or an access key pair below. Leave all empty to use the server's AWS profile or instance role.",
      showIf: BEDROCK,
      schema: str(4000),
    },
    { key: "awsAccessKeyId", label: "AWS access key ID", type: "text", env: "AWS_ACCESS_KEY_ID", showIf: BEDROCK, schema: z.string().trim().regex(/^[A-Z0-9]{16,128}$/, "expected an access key ID like AKIA…") },
    { key: "awsSecretAccessKey", label: "AWS secret access key", type: "secret", env: "AWS_SECRET_ACCESS_KEY", showIf: BEDROCK, schema: str(200) },
    { key: "awsProfile", label: "AWS profile (optional)", type: "text", env: "AWS_PROFILE", showIf: BEDROCK, schema: str(100) },
  ],
  embeddings: [
    {
      key: "provider",
      label: "Embeddings",
      type: "select",
      env: "EMBEDDINGS_PROVIDER",
      default: "auto",
      options: [
        { value: "auto", label: "Automatic (Bedrock on Bedrock, Voyage if a key is set)" },
        { value: "bedrock", label: "Amazon Titan (your AWS account)" },
        { value: "voyage", label: "Voyage AI" },
        { value: "off", label: "Off (keyword search only)" },
      ],
      schema: z.enum(["auto", "bedrock", "voyage", "off"]),
    },
    { key: "voyageApiKey", label: "Voyage API key", type: "secret", env: "VOYAGE_API_KEY", showIf: { key: "provider", in: ["auto", "voyage"] }, schema: str(200) },
  ],
  google: [
    {
      key: "clientId",
      label: "OAuth client ID",
      type: "text",
      env: "GOOGLE_CLIENT_ID",
      placeholder: "…apps.googleusercontent.com",
      help: "Google Cloud console → Credentials → OAuth client (Web application).",
      schema: z.string().trim().regex(/\.apps\.googleusercontent\.com$/, "expected an ID ending in .apps.googleusercontent.com"),
    },
    { key: "clientSecret", label: "OAuth client secret", type: "secret", env: "GOOGLE_CLIENT_SECRET", schema: str(200) },
  ],
  whatsapp: [
    {
      key: "enabled",
      label: "WhatsApp",
      type: "select",
      env: "WHATSAPP_ENABLED",
      default: "off",
      options: [
        { value: "off", label: "Off" },
        { value: "on", label: "On (linked device on a spare number)" },
      ],
      help: "Unofficial: Steward runs as a linked device (like WhatsApp Web) on a second number. WhatsApp may ban numbers used by bots, so never link your main number.",
      schema: z.enum(["off", "on"]),
    },
    {
      key: "ownerNumber",
      label: "Your number (the only one Steward answers)",
      type: "text",
      env: "WHATSAPP_OWNER_NUMBER",
      placeholder: "+91 98765 43210",
      help: "Your primary number with country code. Messages from any other number are ignored.",
      showIf: { key: "enabled", in: ["on"] },
      schema: z
        .string()
        .transform((v) => v.replace(/[\s()+-]/g, ""))
        .pipe(z.string().regex(/^\d{8,15}$/, "enter the full number with country code, e.g. +91 98765 43210")),
    },
    {
      key: "proactiveChannel",
      label: "Send briefs, nudges and reviews to",
      type: "select",
      env: "STEWARD_PROACTIVE_CHANNEL",
      default: "auto",
      options: [
        { value: "auto", label: "Automatic (WhatsApp when connected, else Telegram)" },
        { value: "whatsapp", label: "WhatsApp (Telegram if WhatsApp is down)" },
        { value: "telegram", label: "Telegram" },
        { value: "both", label: "Both" },
      ],
      schema: z.enum(["auto", "whatsapp", "telegram", "both"]),
    },
  ],
  nace: [
    { key: "apiKey", label: "Nace API key", type: "secret", env: "NACE_API_KEY", placeholder: "nace_sk_…", schema: z.string().trim().regex(/^nace_sk_[A-Za-z0-9_-]{8,}$/, "expected a key starting with nace_sk_") },
  ],
  limits: [
    {
      key: "dailyBudgetUsd",
      label: "Daily AI spend cap (USD)",
      type: "number",
      env: "DAILY_LLM_BUDGET_USD",
      default: 2,
      help: "Replies from the model pause for the rest of the day once estimated spend reaches this. Shortcuts keep working.",
      schema: z.number().min(0.1).max(100),
    },
    {
      key: "proactiveBudgetUsd",
      label: "Background work allowance (USD)",
      type: "number",
      env: "PROACTIVE_DAILY_BUDGET_USD",
      default: 0.5,
      help: "Part of the daily cap that briefs, nudges and other background work may use.",
      schema: z.number().min(0).max(100),
    },
  ],
} satisfies Record<string, FieldDef[]>;

export type Section = keyof typeof SECTIONS;
export const SECTION_IDS = Object.keys(SECTIONS) as Section[];

export interface SectionValues {
  telegram: { botToken?: string; chatId?: number };
  claude: {
    provider: "anthropic" | "bedrock";
    anthropicApiKey?: string;
    awsRegion?: string;
    bedrockApiKey?: string;
    awsAccessKeyId?: string;
    awsSecretAccessKey?: string;
    awsProfile?: string;
  };
  embeddings: { provider: "auto" | "bedrock" | "voyage" | "off"; voyageApiKey?: string };
  google: { clientId?: string; clientSecret?: string };
  whatsapp: { enabled: "off" | "on"; ownerNumber?: string; proactiveChannel: "auto" | "whatsapp" | "telegram" | "both" };
  nace: { apiKey?: string };
  limits: { dailyBudgetUsd: number; proactiveBudgetUsd: number };
}

export type Source = "env" | "dashboard" | "default" | "unset";

/** What the dashboard sees. Secret values never leave the server. */
export interface FieldView {
  key: string;
  label: string;
  type: FieldType;
  env: string;
  source: Source;
  isSet: boolean;
  value: FieldValue | null;
  options?: FieldDef["options"];
  placeholder?: string;
  help?: string;
  showIf?: FieldDef["showIf"];
}

export class ConfigError extends Error {}

/** Nace's key predates this module and keeps its storage row. */
const storageKey = (s: Section): Provider => (s === "nace" ? "nace" : `config.${s}`);

type Stored = Record<string, FieldValue>;
type Listener = (section: Section) => void | Promise<void>;

export class RuntimeConfig {
  private stored = new Map<Section, Stored>();
  private listeners: Listener[] = [];

  private constructor(
    private store: IntegrationStore,
    private env: Record<string, string | undefined>,
  ) {}

  static async load(store: IntegrationStore, env: Record<string, string | undefined> = process.env): Promise<RuntimeConfig> {
    const cfg = new RuntimeConfig(store, Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== "")));
    for (const s of SECTION_IDS) {
      const row = await store.get<Stored>(storageKey(s));
      cfg.stored.set(s, row?.credentials ?? {});
    }
    return cfg;
  }

  private def(section: Section, key: string): FieldDef {
    const d = (SECTIONS[section] as FieldDef[]).find((f) => f.key === key);
    if (!d) throw new ConfigError(`unknown setting ${section}.${key}`);
    return d;
  }

  private fromEnv(d: FieldDef): FieldValue | undefined {
    const raw = [d.env, ...(d.envAliases ?? [])].map((k) => this.env[k]).find((v) => v !== undefined);
    if (raw === undefined) return undefined;
    if (d.type !== "number") return raw;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }

  private resolve(section: Section, d: FieldDef): { value: FieldValue | undefined; source: Source } {
    const e = this.fromEnv(d);
    if (e !== undefined) return { value: e, source: "env" };
    const s = this.stored.get(section)?.[d.key];
    if (s !== undefined) return { value: s, source: "dashboard" };
    if (d.default !== undefined) return { value: d.default, source: "default" };
    return { value: undefined, source: "unset" };
  }

  get<S extends Section>(section: S): SectionValues[S] {
    const out: Record<string, FieldValue | undefined> = {};
    for (const d of SECTIONS[section] as FieldDef[]) out[d.key] = this.resolve(section, d).value;
    return out as SectionValues[S];
  }

  limits() {
    const l = this.get("limits");
    return { dailyBudgetUsd: l.dailyBudgetUsd, proactiveBudgetUsd: Math.min(l.proactiveBudgetUsd, l.dailyBudgetUsd) };
  }

  isEnvLocked(section: Section, key: string): boolean {
    return this.fromEnv(this.def(section, key)) !== undefined;
  }

  view(): Record<Section, FieldView[]> {
    const out = {} as Record<Section, FieldView[]>;
    for (const s of SECTION_IDS) {
      out[s] = (SECTIONS[s] as FieldDef[])
        .filter((d) => !d.internal)
        .map((d) => {
          const { value, source } = this.resolve(s, d);
          return {
            key: d.key,
            label: d.label,
            type: d.type,
            env: d.env,
            source,
            isSet: value !== undefined,
            value: d.type === "secret" ? null : (value ?? null),
            options: d.options,
            placeholder: d.placeholder,
            help: d.help,
            showIf: d.showIf,
          };
        });
    }
    return out;
  }

  /**
   * Update a section from the dashboard. `null` or "" clears a value; omitted keys are kept
   * (so secrets don't need re-entering). Env-locked and internal fields are rejected.
   */
  async update(section: Section, values: Record<string, unknown>, opts: { internal?: boolean } = {}): Promise<void> {
    if (!SECTION_IDS.includes(section)) throw new ConfigError(`unknown section ${section}`);
    const next: Stored = { ...(this.stored.get(section) ?? {}) };
    for (const [key, raw] of Object.entries(values)) {
      const d = this.def(section, key);
      if (d.internal && !opts.internal) throw new ConfigError(`${d.label} can't be edited here`);
      if (this.isEnvLocked(section, key)) throw new ConfigError(`${d.label} is set by ${d.env} in the server environment; change it there`);
      if (raw === null || raw === undefined || raw === "") {
        delete next[key];
        continue;
      }
      const candidate = d.type === "number" && typeof raw === "string" ? Number(raw) : raw;
      const parsed = d.schema.safeParse(candidate);
      if (!parsed.success) throw new ConfigError(`${d.label}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      next[key] = parsed.data;
    }
    const prev = this.stored.get(section) ?? {};
    this.stored.set(section, next);
    try {
      this.checkSection(section);
    } catch (err) {
      this.stored.set(section, prev);
      throw err;
    }
    await this.store.save(storageKey(section), { credentials: next, status: Object.keys(next).length ? "connected" : "disconnected" });
    for (const l of this.listeners) await l(section);
  }

  /** Cross-field rules, checked on the resolved (env + dashboard) values. */
  private checkSection(section: Section) {
    if (section === "claude") {
      const c = this.get("claude");
      if (c.provider === "bedrock" && !c.awsRegion) throw new ConfigError("Amazon Bedrock needs an AWS region");
      if ((c.awsAccessKeyId === undefined) !== (c.awsSecretAccessKey === undefined)) {
        throw new ConfigError("Enter both the AWS access key ID and the secret access key (or neither)");
      }
    }
    if (section === "whatsapp") {
      const w = this.get("whatsapp");
      if (w.enabled === "on" && !w.ownerNumber) throw new ConfigError("Add your own number so Steward knows whose messages to answer");
    }
    if (section === "limits") {
      const l = this.get("limits");
      if (l.proactiveBudgetUsd > l.dailyBudgetUsd) throw new ConfigError("The background allowance can't exceed the daily cap");
    }
  }

  onChange(listener: Listener): void {
    this.listeners.push(listener);
  }
}
