/**
 * Model connections (Connectors → Models), nod-style: every provider and its models are pre-loaded
 * with prices (packages/brain/src/catalog); the user picks a provider, pastes a key, and selects a
 * model. Several connections may exist; exactly one selection is active (main + fast model, both
 * from the same connection). The decision model (decider.ts) is chosen here too.
 *
 *   - Connections live in `model_connections` (fields, secrets included, AES-GCM encrypted with
 *     APP_SECRET; never returned). Removal is a soft delete.
 *   - The selection and the decision choice live in the `models` integration row.
 *   - Env vars still work: STEWARD_PROVIDER (+ STEWARD_PROVIDER_API_KEY, STEWARD_MODEL, AWS_*…)
 *     defines the server-managed connection `env` and forces the selection onto it; a provider's own
 *     key variable (ANTHROPIC_API_KEY, OPENAI_API_KEY, GROQ_API_KEY…) shows up as `env-<provider>`.
 *     STEWARD_CHAT_MODEL locks the chat model on Claude connections. All of them are `lockedByEnv`.
 *   - On first boot the old `claude` / `chat` config sections become one connection + selection
 *     (`migrateLegacy`, once, idempotent), so existing users see no change.
 */
import {
  type CatalogModel,
  type ClaudeClient,
  type DeciderOptions,
  type DecisionSource,
  type Decider,
  type LlmDeps,
  type ModelPrice,
  type ProviderDef,
  DEFAULT_CHAT_MODEL,
  ModelDecider,
  NaceDecider,
  ROUTES,
  bedrockBaseId,
  catalogModels,
  catalogProviders,
  createClaudeClient,
  createDecider,
  findCatalogModel,
  isBedrockClaudeModel,
  isClaudeKind,
  keyHint,
  providerDef,
  runsOnClaudeSdk,
  unavailableClient,
} from "@steward/brain";
import {
  type DB,
  type ModelConnectionRow,
  type ModelConnectionStatus,
  createModelConnection,
  listModelConnections,
  modelConnections,
  removeModelConnection,
  updateModelConnection,
} from "@steward/core";
import { and, isNull } from "drizzle-orm";
import type { JWTVerifyGetKey } from "jose";
import { ChatGptPlan, asOwner, clearedTokens } from "./chatgpt-plan.ts";
import type { RuntimeConfig } from "./config.ts";
import { decryptJson, encryptJson } from "./crypto.ts";
import { type ChatGptDiscovery, ChatGptSignInError } from "./integrations/chatgpt-signin.ts";
import type { IntegrationStore } from "./integrations/store.ts";
import { type FetchLike, classifyFailure, failureText, listAccountModels, mergeWithCatalog, probeModel } from "./model-discovery.ts";

// ---------- API types (mirrored in apps/web/src/lib/api.ts) ----------
export type ConnectionStatus = ModelConnectionStatus;
export interface ModelConnection {
  id: string;
  provider: string;
  label: string;
  status: ConnectionStatus;
  error?: string;
  checkedAt?: string;
  models: CatalogModel[];
  modelsSource: "account" | "catalog";
  fields: Record<string, string>;
  hasKey: boolean;
  lockedByEnv: boolean;
  /** ChatGPT plan connections: who is signed in and whether plan usage is allowed. */
  plan?: ChatGptPlanView;
}
export interface ChatGptPlanView {
  signedIn: boolean;
  email?: string;
  /** The grant includes chatgpt.tokens.use.direct (else: offer to enable it, no inference). */
  planUsage: boolean;
  /** The usage limit paused plan requests (Usage limit reached · Manage usage). */
  limited: boolean;
  /** Show the one-time "You're using your ChatGPT plan" welcome. */
  welcomePending: boolean;
}
export interface ModelSelection {
  connectionId: string;
  model: string;
  fastModel: string;
}
export interface DecisionChoice {
  source: DecisionSource;
  connectionId?: string;
  model?: string;
  naceConfigured: boolean;
  active: string;
}
export interface ModelsView {
  connections: ModelConnection[];
  selection: ModelSelection | null;
  decisions: DecisionChoice;
}
export interface CheckResult {
  ok: boolean;
  error?: string;
  fallback?: { model: string; name: string };
}

export class ModelsError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 422,
    message: string,
    readonly extra: Record<string, string> = {},
  ) {
    super(message);
  }
}

/** Stored in the `models` integration row. */
interface State {
  selection?: ModelSelection | null;
  decisions?: { source: DecisionSource; connectionId?: string; model?: string };
  /** The old `claude` section was migrated (never again). */
  migrated?: boolean;
}

interface Conn {
  id: string;
  provider: string;
  label: string;
  fields: Record<string, string>;
  status: ConnectionStatus;
  error: string | null;
  checkedAt: Date | null;
  models: CatalogModel[];
  modelsSource: "account" | "catalog";
  lockedByEnv: boolean;
}

export interface ModelsDeps {
  db: DB;
  secret: string;
  config: RuntimeConfig;
  store: IntegrationStore;
  /** Environment (defaults to process.env). */
  env?: Record<string, string | undefined>;
  /** For model lists (tests pass a mock). */
  fetch?: FetchLike;
  now?: () => Date;
  log?: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
  /** Called after anything that changes the active client or the view (rebuild + live update). */
  onChange?: () => void;
  /** Daily cap for the decision check's structured call. */
  dailyBudgetUsd?: () => number;
  /** Check request timeout (20 s). */
  checkTimeoutMs?: number;
  /** ChatGPT plan sign-in (tests: a local key set and discovery document; loopback listener off). */
  chatgpt?: { jwks?: JWTVerifyGetKey; discovery?: ChatGptDiscovery; loopback?: boolean; revokeBackoffMs?: number };
}

const SELECTED_ENV = "env";
const LABEL_MAX = 80;
const SECRET_KEYS = new Set(["apiKey", "secretAccessKey"]);

/** Bedrock credentials of connections migrated from the old `claude` section: no longer in the form, still honoured. */
const LEGACY_BEDROCK_FIELDS = ["accessKeyId", "secretAccessKey", "profile"] as const;

/** Models can be listed from the account (Bedrock: only with a Bedrock API key; access keys would need SigV4). */
const listsAccountModels = (def: ProviderDef, fields: Record<string, string>) => def.accountModels && (def.id !== "bedrock" || Boolean(fields.apiKey));

const isSecretField = (def: ProviderDef | undefined, key: string) => SECRET_KEYS.has(key) || Boolean(def?.fields.some((f) => f.key === key && f.type === "secret"));

function customPriceOf(fields: Record<string, string>): ModelPrice | null {
  const i = fields.inputPricePerM;
  const o = fields.outputPricePerM;
  if (!i && !o) return null;
  return { input: Number(i || 0), output: Number(o || 0) };
}

export class ModelsManager {
  private conns: Conn[] = [];
  private state: State = {};
  private envStatus = new Map<string, { status: ConnectionStatus; error: string | null; checkedAt: Date | null }>();
  private env: Record<string, string | undefined>;
  private fetchFn: FetchLike;
  private now: () => Date;
  private timeoutMs: number;
  /** ChatGPT plan connections: sign-in, tokens, the usage-limit pause (chatgpt-plan.ts). */
  readonly plan: ChatGptPlan;
  private planWelcomeSeen = false;

  private constructor(private deps: ModelsDeps) {
    this.env = Object.fromEntries(Object.entries(deps.env ?? process.env).filter(([, v]) => v !== undefined && v !== ""));
    this.fetchFn = deps.fetch ?? ((url, init) => fetch(url, init));
    this.now = deps.now ?? (() => new Date());
    this.timeoutMs = deps.checkTimeoutMs ?? 20_000;
    this.plan = new ChatGptPlan({
      store: deps.store,
      fetch: this.fetchFn,
      now: this.now,
      log: deps.log,
      jwks: deps.chatgpt?.jwks,
      discovery: deps.chatgpt?.discovery,
      loopback: deps.chatgpt?.loopback ?? !deps.fetch,
      revokeBackoffMs: deps.chatgpt?.revokeBackoffMs,
      host: {
        fields: (id) => this.find(id)?.fields,
        status: (id) => this.find(id)?.status,
        save: async (id, patch) => {
          await updateModelConnection(
            this.deps.db,
            id,
            {
              ...(patch.fields && { fieldsEnc: encryptJson(this.deps.secret, patch.fields) }),
              ...(patch.status && { status: patch.status, checkedAt: this.now() }),
              ...(patch.error !== undefined && { error: patch.error }),
            },
            this.now(),
          );
          await this.refresh();
          this.changed();
        },
      },
    });
  }

  /** Load connections and state; migrates the old `claude` section once. */
  static async load(deps: ModelsDeps): Promise<ModelsManager> {
    const m = new ModelsManager(deps);
    m.state = (await deps.store.get<State>("models"))?.credentials ?? {};
    await m.refresh();
    if (!m.state.migrated) await m.migrateLegacy();
    m.planWelcomeSeen = (await deps.store.get<{ welcomeSeen?: boolean }>("chatgpt"))?.credentials?.welcomeSeen === true;
    return m;
  }

  // ---------- storage ----------
  private async refresh(): Promise<void> {
    const rows = await listModelConnections(this.deps.db);
    this.conns = [...this.envConnections(), ...rows.map((r) => this.fromRow(r))];
  }

  private fromRow(r: ModelConnectionRow): Conn {
    let fields: Record<string, string> = {};
    try {
      fields = r.fieldsEnc ? decryptJson<Record<string, string>>(this.deps.secret, r.fieldsEnc) : {};
    } catch {
      fields = {};
    }
    return {
      id: r.id,
      provider: r.provider,
      label: r.label,
      fields,
      status: r.status,
      error: r.error,
      checkedAt: r.checkedAt,
      models: r.modelsCache.length ? (r.modelsCache as CatalogModel[]) : catalogModels(r.provider),
      modelsSource: r.modelsSource,
      lockedByEnv: false,
    };
  }

  private async saveState(patch: Partial<State>): Promise<void> {
    this.state = { ...this.state, ...patch };
    await this.deps.store.save("models", { credentials: this.state, status: "connected" });
  }

  private changed(): void {
    this.deps.onChange?.();
  }

  // ---------- env connections ----------
  /** STEWARD_PROVIDER: the server-managed connection the selection is forced onto. */
  private primaryEnvProvider(): string | undefined {
    const p = this.env.STEWARD_PROVIDER?.trim();
    // A sign-in provider (ChatGPT) has no key to put in the environment.
    return p && providerDef(p) && !providerDef(p)!.signIn ? p : undefined;
  }

  private envConnections(): Conn[] {
    const out: Conn[] = [];
    const c = this.deps.config.get("claude");
    const primary = this.primaryEnvProvider();
    const mk = (id: string, provider: string, fields: Record<string, string>, label?: string): Conn => {
      const st = this.envStatus.get(id);
      const def = providerDef(provider)!;
      return {
        id,
        provider,
        label: label ?? `${def.label} (server settings)`,
        fields: Object.fromEntries(Object.entries(fields).filter(([, v]) => typeof v === "string" && v !== "")),
        status: st?.status ?? "unchecked",
        error: st?.error ?? null,
        checkedAt: st?.checkedAt ?? null,
        models: catalogModels(provider),
        modelsSource: "catalog",
        lockedByEnv: true,
      };
    };
    if (primary) {
      const fields: Record<string, string> =
        primary === "anthropic"
          ? { apiKey: c.anthropicApiKey ?? "" }
          : primary === "bedrock"
            ? { region: c.awsRegion ?? "", apiKey: c.bedrockApiKey ?? "", accessKeyId: c.awsAccessKeyId ?? "", secretAccessKey: c.awsSecretAccessKey ?? "", profile: c.awsProfile ?? "" }
            : {
                apiKey: c.providerApiKey ?? (providerDef(primary)?.envKey ? (this.env[providerDef(primary)!.envKey!] ?? "") : ""),
                baseUrl: c.baseUrl ?? "",
                inputPricePerM: this.env.STEWARD_INPUT_PRICE_PER_M ?? "",
                outputPricePerM: this.env.STEWARD_OUTPUT_PRICE_PER_M ?? "",
                images: c.images === "off" ? "off" : "",
              };
      const conn = mk(SELECTED_ENV, primary, fields);
      const model = this.envMainModel(primary);
      if (model && !findCatalogModel(primary, model, conn.models)) conn.models = [...conn.models, this.unknownModel(conn, model)];
      out.push(conn);
    }
    // A provider's own key variable (nod-style): ANTHROPIC_API_KEY, OPENAI_API_KEY, GROQ_API_KEY…
    for (const def of catalogProviders()) {
      const d = providerDef(def.id)!;
      if (def.id === primary || !d.envKey || d.runtime === "bedrock") continue;
      if (def.fields.some((f) => f.required && f.key !== "apiKey")) continue; // needs more than a key (Azure, Cloudflare)
      const key = this.env[d.envKey] ?? (def.id === "anthropic" ? this.env.ANTHROPIC_AUTH_TOKEN : undefined);
      if (!key) continue;
      out.push(mk(`env-${def.id}`, def.id, { apiKey: def.id === "anthropic" && !this.env.ANTHROPIC_API_KEY ? "" : key }));
    }
    // Bedrock from its own variables (a long-term key and a region).
    if (primary !== "bedrock" && this.env.AWS_BEARER_TOKEN_BEDROCK && (this.env.AWS_REGION ?? this.env.AWS_DEFAULT_REGION)) {
      out.push(mk("env-bedrock", "bedrock", { region: this.env.AWS_REGION ?? this.env.AWS_DEFAULT_REGION ?? "", apiKey: this.env.AWS_BEARER_TOKEN_BEDROCK }));
    }
    return out;
  }

  private envMainModel(provider: string): string | undefined {
    // Bedrock runs any model: STEWARD_MODEL works there too (STEWARD_CHAT_MODEL, a Claude model, wins).
    if (provider === "bedrock") return this.env.STEWARD_CHAT_MODEL ?? this.env.STEWARD_MODEL;
    return isClaudeKind(provider) ? this.env.STEWARD_CHAT_MODEL : this.env.STEWARD_MODEL;
  }

  private unknownModel(conn: Pick<Conn, "provider" | "fields">, id: string): CatalogModel {
    const def = providerDef(conn.provider);
    return {
      id,
      name: id,
      input: conn.fields.images === "off" ? ["text"] : ["text", "image"],
      reasoning: false,
      contextWindow: null,
      maxOutput: null,
      price: def?.customPrice ? customPriceOf(conn.fields) : null,
    };
  }

  // ---------- legacy migration ----------
  /**
   * The old single-provider settings (`claude` section, `chat.model`) become one connection plus the
   * selection, so current users see no change. Runs once (state.migrated); env-managed values stay
   * env connections and aren't copied.
   */
  private async migrateLegacy(): Promise<void> {
    const cfg = this.deps.config;
    const s = cfg.storedValues("claude") as Record<string, string | number | undefined>;
    const chatStored = cfg.storedValues("chat") as Record<string, string | undefined>;
    const at = this.now();
    const primary = this.primaryEnvProvider();
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const provider = primary ?? str(s.provider) ?? "anthropic";
    const chatModel = this.env.STEWARD_CHAT_MODEL ?? str(chatStored.model) ?? DEFAULT_CHAT_MODEL;
    let legacy: Conn | undefined;

    if (!primary && providerDef(provider)) {
      const def = providerDef(provider)!;
      let fields: Record<string, string> = {};
      let create = false;
      if (provider === "anthropic") {
        create = Boolean(str(s.anthropicApiKey));
        fields = { apiKey: str(s.anthropicApiKey) ?? "" };
      } else if (provider === "bedrock") {
        create = true;
        const c = cfg.get("claude");
        fields = { region: c.awsRegion ?? "", apiKey: str(s.bedrockApiKey) ?? "", accessKeyId: str(s.awsAccessKeyId) ?? "", secretAccessKey: str(s.awsSecretAccessKey) ?? "", profile: str(s.awsProfile) ?? "" };
      } else {
        create = true;
        fields = { apiKey: str(s.providerApiKey) ?? "", baseUrl: str(s.baseUrl) ?? "", ...(s.images === "off" && { images: "off" }) };
        const model = str(s.model);
        // The old manual prices survive only for models the catalog doesn't price.
        if (model && !findCatalogModel(provider, model) && (Number(s.inputPricePerM ?? 0) > 0 || Number(s.outputPricePerM ?? 0) > 0)) {
          fields.inputPricePerM = String(s.inputPricePerM ?? 0);
          fields.outputPricePerM = String(s.outputPricePerM ?? 0);
        }
      }
      if (create) {
        fields = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== ""));
        const models = catalogModels(provider);
        const extra = [str(s.model), str(s.fastModel)].filter((id): id is string => Boolean(id) && !isClaudeKind(provider) && !findCatalogModel(provider, id!, models));
        const row = await createModelConnection(
          this.deps.db,
          {
            provider,
            label: def.label,
            fieldsEnc: encryptJson(this.deps.secret, fields),
            modelsCache: [...models, ...[...new Set(extra)].map((id) => this.unknownModel({ provider, fields }, id))],
            modelsSource: "catalog",
          },
          at,
        );
        legacy = this.fromRow(row);
      }
    }
    // A Claude key kept for web research next to another provider becomes its own connection.
    if (provider !== "anthropic" && str(s.anthropicApiKey) && !this.env.ANTHROPIC_API_KEY) {
      const def = providerDef("anthropic")!;
      await createModelConnection(
        this.deps.db,
        { provider: "anthropic", label: def.label, fieldsEnc: encryptJson(this.deps.secret, { apiKey: str(s.anthropicApiKey)! }), modelsCache: catalogModels("anthropic"), modelsSource: "catalog" },
        at,
      );
    }
    await this.refresh();

    let selection: ModelSelection | null = this.state.selection ?? null;
    if (!selection) {
      const target = primary ? this.conns.find((c) => c.id === SELECTED_ENV) : (legacy ?? (provider === "anthropic" ? this.conns.find((c) => c.id === "env-anthropic") : undefined));
      if (target) {
        const claude = isClaudeKind(target.provider);
        const main = claude ? chatModel : (this.env.STEWARD_MODEL ?? str(s.model));
        const fast = claude ? ROUTES.classify.model : (this.env.STEWARD_FAST_MODEL ?? str(s.fastModel) ?? main);
        if (main) selection = { connectionId: target.id, model: main, fastModel: fast || main };
      }
    }
    await this.saveState({ migrated: true, selection });
    this.deps.log?.info({ connection: legacy?.provider ?? null, selection: selection ? `${selection.connectionId}:${selection.model}` : null }, "model settings migrated to connections");
  }

  // ---------- reads ----------
  private find(id: string): Conn | undefined {
    return this.conns.find((c) => c.id === id);
  }

  private must(id: string): Conn {
    const c = this.find(id);
    if (!c) throw new ModelsError(404, "No such model connection.");
    return c;
  }

  /** The active selection (env-forced, else saved, else null). */
  selection(): ModelSelection | null {
    const primary = this.primaryEnvProvider();
    const saved = this.state.selection ?? null;
    let sel: ModelSelection | null = null;
    if (primary) {
      const env = this.find(SELECTED_ENV)!;
      const def = providerDef(primary)!;
      const fromSaved = saved?.connectionId === SELECTED_ENV ? saved : null;
      const main = this.envMainModel(primary) ?? fromSaved?.model ?? def.recommended?.main ?? env.models[0]?.id;
      if (!main) return null;
      const fast = this.env.STEWARD_FAST_MODEL ?? fromSaved?.fastModel ?? this.defaultFast(env, main);
      sel = { connectionId: SELECTED_ENV, model: main, fastModel: fast };
    } else if (saved && this.find(saved.connectionId)) {
      sel = { ...saved };
    }
    if (sel && this.env.STEWARD_CHAT_MODEL && isClaudeKind(this.find(sel.connectionId)!.provider)) sel.model = this.env.STEWARD_CHAT_MODEL;
    return sel;
  }

  /**
   * The fast model when none is chosen: Claude API → Haiku; Bedrock with a Claude main model → Haiku
   * in the same inference profile (else the recommended one); Bedrock with any other model → the same
   * model (so it stays on one API); others → the provider's recommended fast model, else the main one.
   */
  private defaultFast(c: Conn, main: string): string {
    const def = providerDef(c.provider);
    if (c.provider === "anthropic") return ROUTES.classify.model;
    if (c.provider === "chatgpt") return c.models.find((m) => m.recommended === "fast" && m.id !== main)?.id ?? main;
    if (c.provider === "bedrock") {
      if (!isBedrockClaudeModel(main)) return main;
      const prefix = main.startsWith("claude-") ? "" : main.slice(0, main.length - bedrockBaseId(main).length);
      const same = `${prefix}anthropic.${ROUTES.classify.model}`;
      if (findCatalogModel(c.provider, same, c.models)?.id === same) return same;
      const rec = def?.recommended?.fast;
      return rec && findCatalogModel(c.provider, rec, c.models) ? rec : ROUTES.classify.model;
    }
    const rec = def?.recommended?.fast;
    return rec && findCatalogModel(c.provider, rec, c.models) ? rec : main;
  }

  /** The selection runs on the Claude SDK (Claude API, or Bedrock with Claude main and fast models). */
  private claudeSelection(c: Conn | undefined, sel: ModelSelection | null): boolean {
    return Boolean(c && sel && runsOnClaudeSdk(c.provider, sel.model, sel.fastModel));
  }

  private naceKey(): string | undefined {
    return this.deps.config.get("nace").apiKey ?? this.env.NACE_API_KEY;
  }

  private modelName(conn: Conn, id: string): string {
    return findCatalogModel(conn.provider, id, conn.models)?.name ?? id;
  }

  decisions(): DecisionChoice {
    const d = this.state.decisions ?? { source: "auto" as const };
    const naceConfigured = Boolean(this.naceKey());
    const sel = this.selection();
    const selConn = sel ? this.find(sel.connectionId) : undefined;
    const fastLabel = selConn && sel ? `${selConn.label} · ${this.modelName(selConn, sel.fastModel)}` : "no model selected";
    let active: string;
    if (d.source === "model" && d.connectionId && d.model && this.find(d.connectionId)) {
      const c = this.find(d.connectionId)!;
      active = `${c.label} · ${this.modelName(c, d.model)}`;
    } else if (d.source === "nace" || (d.source === "auto" && naceConfigured)) {
      active = naceConfigured ? "Nace Drex" : `${fastLabel} (Nace needs a key)`;
    } else {
      active = fastLabel;
    }
    return { source: d.source, ...(d.connectionId && { connectionId: d.connectionId }), ...(d.model && { model: d.model }), naceConfigured, active };
  }

  private statusOf(c: Conn): ConnectionStatus {
    const def = providerDef(c.provider);
    if (c.provider === "chatgpt" && !c.fields.refreshToken && !c.fields.accessToken) return "needs_signin";
    // Bedrock connections migrated from the old settings may use access keys, a profile or the server's
    // AWS role instead of an API key (new ones can't be saved without one).
    const needsKey = c.provider !== "bedrock" && def?.fields.some((f) => f.required && f.type === "secret" && !c.fields[f.key]);
    if (needsKey && !(c.provider === "anthropic" && c.lockedByEnv && this.env.ANTHROPIC_AUTH_TOKEN)) return "needs_key";
    return c.status;
  }

  private toView(c: Conn): ModelConnection {
    const def = providerDef(c.provider);
    const visible = Object.fromEntries(
      Object.entries(c.fields).filter(([k]) => !isSecretField(def, k) && (def?.fields.some((f) => f.key === k) ?? false)),
    );
    return {
      id: c.id,
      provider: c.provider,
      label: c.label,
      status: this.statusOf(c),
      ...(c.error && { error: c.error }),
      ...(c.checkedAt && { checkedAt: c.checkedAt.toISOString() }),
      models: c.models,
      modelsSource: c.modelsSource,
      fields: visible,
      hasKey: Boolean(c.fields.apiKey || c.fields.secretAccessKey || c.fields.refreshToken),
      lockedByEnv: c.lockedByEnv,
      ...(c.provider === "chatgpt" && { plan: this.planView(c) }),
    };
  }

  private planView(c: Conn): ChatGptPlanView {
    const signedIn = Boolean(c.fields.refreshToken || c.fields.accessToken);
    const planUsage = signedIn && c.fields.planUsage !== "off";
    return { signedIn, ...(c.fields.email && { email: c.fields.email }), planUsage, limited: c.status === "usage_limit", welcomePending: planUsage && !this.planWelcomeSeen };
  }

  view(): ModelsView {
    return { connections: this.conns.map((c) => this.toView(c)), selection: this.selection(), decisions: this.decisions() };
  }

  catalog() {
    return { providers: catalogProviders() };
  }

  keyHint(provider: string, apiKey: string): { matches: boolean; likelyProvider?: string } {
    if (!providerDef(provider)) throw new ModelsError(404, "Unknown provider.");
    return keyHint(provider, apiKey);
  }

  // ---------- validation ----------
  private validateFields(def: ProviderDef, raw: Record<string, string>, previous?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    // A migrated Bedrock connection without an API key keeps working on its AWS credentials.
    const legacyAws = def.id === "bedrock" && previous && !previous.apiKey;
    for (const f of def.fields) {
      let v = typeof raw[f.key] === "string" ? raw[f.key]!.trim() : undefined;
      // Empty secret on edit = keep the old one.
      if ((v === undefined || v === "") && previous && f.type === "secret") v = previous[f.key];
      else if (v === undefined && previous) v = previous[f.key];
      if (!v) {
        if (f.required && !(legacyAws && f.key === "apiKey")) throw new ModelsError(422, `${f.label} is required.`);
        continue;
      }
      if (v.length > 4000) throw new ModelsError(422, `${f.label} is too long.`);
      if (f.type === "secret" && /[\s\x00-\x1f\x7f]/.test(v)) throw new ModelsError(422, `${f.label} can't contain spaces or control characters. Paste it again.`);
      if (f.type === "url") {
        let u: URL;
        try {
          u = new URL(v);
        } catch {
          throw new ModelsError(422, `${f.label}: enter a full address like ${f.placeholder ?? "https://…"}`);
        }
        if (u.protocol !== "http:" && u.protocol !== "https:") throw new ModelsError(422, `${f.label} must start with http:// or https://`);
        if (u.username || u.password) throw new ModelsError(422, `${f.label} can't contain a user name or password; use the API key field.`);
        if (def.id === "azure" && u.protocol === "http:" && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) throw new ModelsError(422, "The Azure endpoint needs HTTPS.");
      }
      if (f.type === "select" && f.options && !f.options.some((o) => o.value === v)) throw new ModelsError(422, `${f.label}: choose one of the options.`);
      if (f.key === "region" && def.id === "bedrock" && !/^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/.test(v)) throw new ModelsError(422, "Expected an AWS region like us-east-1.");
      if (f.key === "accountId" && !/^[a-f0-9]{32}$/i.test(v)) throw new ModelsError(422, "The Cloudflare account ID is 32 hexadecimal characters.");
      if (f.key === "gatewayId" && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(v)) throw new ModelsError(422, "A gateway ID has lowercase letters, digits and hyphens.");
      if (f.key === "deployment" && !/^[\w.-]{1,64}$/.test(v)) throw new ModelsError(422, "Enter the deployment name as shown in Azure.");
      if (f.key === "accessKeyId" && !/^[A-Z0-9]{16,128}$/.test(v)) throw new ModelsError(422, "Expected an access key ID like AKIA…");
      if (f.key === "inputPricePerM" || f.key === "outputPricePerM") {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 1000) throw new ModelsError(422, `${f.label}: a number from 0 to 1000.`);
      }
      out[f.key] = v;
    }
    // Hidden legacy AWS credentials stay until an API key replaces them.
    if (def.id === "bedrock" && previous && !out.apiKey) for (const k of LEGACY_BEDROCK_FIELDS) if (previous[k]) out[k] = previous[k];
    if (out.apiKey) {
      const hint = keyHint(def.id, out.apiKey);
      if (!hint.matches && hint.likelyProvider) {
        const other = providerDef(hint.likelyProvider)!;
        throw new ModelsError(422, `This looks like a key for ${other.label}. Choose ${other.label} or enter a key for ${def.label}.`, { suggestedProvider: other.id });
      }
    }
    if (def.runtime === "compat" && !def.baseUrl?.(out)) throw new ModelsError(422, `${def.label} needs its address.`);
    return out;
  }

  /**
   * The account's models merged with the catalog. Throws 422 with the provider's reason. With
   * `orCatalog`, a Bedrock key that may call models but not list them (403 on bedrock:List…) gives
   * null: the connection is saved with the bundled catalog and the check tells whether it works.
   */
  private async discover(def: ProviderDef, fields: Record<string, string>, opts: { orCatalog?: boolean } = {}): Promise<CatalogModel[] | null> {
    try {
      const listed = await listAccountModels(def, fields, this.fetchFn);
      const merged = mergeWithCatalog(def, listed, catalogModels(def.id), customPriceOf(fields));
      if (!merged.length) throw new ModelsError(422, `${def.label} listed no chat models for this account.`);
      return merged;
    } catch (err) {
      if (err instanceof ModelsError) throw err;
      const f = classifyFailure(err);
      if (opts.orCatalog && def.id === "bedrock" && f.status === 403 && /not authorized to perform:?\s*bedrock:List/i.test(f.reason)) {
        this.deps.log?.warn({ reason: f.reason }, "Bedrock key can't list models; using the bundled catalog");
        return null;
      }
      throw new ModelsError(422, failureText(def.label, classifyFailure(err), [fields.apiKey ?? "", fields.secretAccessKey ?? ""]).replace(" didn't answer within 20 seconds", " didn't answer in time"));
    }
  }

  // ---------- mutations ----------
  async create(input: { provider: string; label?: string; fields: Record<string, string> }): Promise<ModelConnection> {
    const def = providerDef(input.provider);
    if (!def) throw new ModelsError(422, "Unknown provider.");
    if (def.signIn) throw new ModelsError(422, `${def.label} connects with Continue with ChatGPT, not a key.`);
    const fields = this.validateFields(def, input.fields ?? {});
    const listed = listsAccountModels(def, fields) ? await this.discover(def, fields, { orCatalog: true }) : null;
    const account = Boolean(listed);
    const models = listed ?? catalogModels(def.id);
    const same = this.conns.filter((c) => c.provider === def.id && !c.lockedByEnv).length;
    const label = input.label?.trim().slice(0, LABEL_MAX) || (same ? `${def.label} (${same + 1})` : def.label);
    const row = await createModelConnection(
      this.deps.db,
      {
        provider: def.id,
        label,
        fieldsEnc: encryptJson(this.deps.secret, fields),
        status: account ? "ok" : "unchecked",
        checkedAt: account ? this.now() : null,
        modelsCache: models,
        modelsSource: account ? "account" : "catalog",
      },
      this.now(),
    );
    await this.refresh();
    this.changed();
    return this.toView(this.must(row.id));
  }

  async update(id: string, input: { label?: string; fields?: Record<string, string> }): Promise<ModelConnection> {
    const c = this.must(id);
    if (c.lockedByEnv) throw new ModelsError(409, "This connection is set in the server environment; change it there.");
    const def = providerDef(c.provider)!;
    const patch: Parameters<typeof updateModelConnection>[2] = {};
    if (input.label !== undefined) patch.label = input.label.trim().slice(0, LABEL_MAX) || def.label;
    if (input.fields && Object.keys(input.fields).length && def.signIn) throw new ModelsError(422, `${def.label} has nothing to edit; sign in again instead.`);
    if (input.fields && !def.signIn) {
      const fields = { ...this.validateFields(def, input.fields, c.fields), ...(c.fields.images && { images: c.fields.images }) };
      const changedFields = JSON.stringify(fields) !== JSON.stringify(c.fields);
      if (changedFields) {
        patch.fieldsEnc = encryptJson(this.deps.secret, fields);
        const listed = listsAccountModels(def, fields) ? await this.discover(def, fields, { orCatalog: true }) : null;
        if (listed) {
          patch.modelsCache = listed;
          patch.modelsSource = "account";
          patch.status = "ok";
          patch.checkedAt = this.now();
        } else {
          patch.status = "unchecked";
        }
        patch.error = null;
      }
    }
    await updateModelConnection(this.deps.db, id, patch, this.now());
    await this.refresh();
    this.changed();
    return this.toView(this.must(id));
  }

  async reload(id: string): Promise<ModelConnection> {
    const c = this.must(id);
    const def = providerDef(c.provider)!;
    if (def.signIn) {
      const models = await this.planModels(c.id);
      await updateModelConnection(this.deps.db, id, { modelsCache: models, modelsSource: "account", ...(c.status !== "usage_limit" && { status: "ok", error: null }), checkedAt: this.now() }, this.now());
      await this.refresh();
      this.changed();
      return this.toView(this.must(id));
    }
    if (!listsAccountModels(def, c.fields)) {
      if (!c.lockedByEnv) await updateModelConnection(this.deps.db, id, { modelsCache: catalogModels(def.id), modelsSource: "catalog" }, this.now());
      await this.refresh();
      return this.toView(this.must(id));
    }
    // A failed reload keeps the saved list (and says why).
    const models = (await this.discover(def, c.fields))!;
    if (c.lockedByEnv) {
      c.models = models;
      c.modelsSource = "account";
      this.setEnvStatus(c.id, "ok", null);
      return this.toView(c);
    }
    await updateModelConnection(this.deps.db, id, { modelsCache: models, modelsSource: "account", status: "ok", error: null, checkedAt: this.now() }, this.now());
    await this.refresh();
    this.changed();
    return this.toView(this.must(id));
  }

  /** Soft-delete a connection. A ChatGPT sign-in is revoked first (`revoked` false = not confirmed). */
  async remove(id: string): Promise<{ revoked?: boolean }> {
    const c = this.must(id);
    if (c.lockedByEnv) throw new ModelsError(409, "This connection is set in the server environment; remove its variable there.");
    const sel = this.selection();
    const others = this.conns.filter((x) => x.id !== id);
    if (sel?.connectionId === id && others.length) throw new ModelsError(409, "This is the connection Steward uses. Select a model from another connection first.");
    const revoked = c.provider === "chatgpt" ? await this.plan.revoke(c.fields) : undefined;
    if (c.provider === "chatgpt") await updateModelConnection(this.deps.db, id, { fieldsEnc: encryptJson(this.deps.secret, clearedTokens(c.fields)) }, this.now());
    await removeModelConnection(this.deps.db, id, this.now());
    const patch: Partial<State> = {};
    if (this.state.selection?.connectionId === id) patch.selection = null;
    if (this.state.decisions?.connectionId === id) patch.decisions = { source: "auto" };
    if (Object.keys(patch).length) await this.saveState(patch);
    await this.refresh();
    this.changed();
    return revoked === undefined ? {} : { revoked };
  }

  /** Save the selection, then run the tiny check (≤ 20 s), offering a smaller model when it fails. */
  async select(input: { connectionId: string; model: string; fastModel?: string }): Promise<CheckResult & { selection: ModelSelection }> {
    const c = this.must(input.connectionId);
    const primary = this.primaryEnvProvider();
    if (primary && c.id !== SELECTED_ENV) throw new ModelsError(409, "STEWARD_PROVIDER in the server environment fixes the connection; change it there.");
    const def = providerDef(c.provider)!;
    const known = (id: string) => def.customPrice || !c.models.length || Boolean(findCatalogModel(c.provider, id, c.models)) || (isClaudeKind(c.provider) && /^claude-/.test(id));
    if (!input.model?.trim() || input.model.length > 200) throw new ModelsError(422, "Choose a model.");
    if (!known(input.model)) throw new ModelsError(422, `${c.label} doesn't list ${input.model}. Reload its models or choose another.`);
    const fastModel = input.fastModel?.trim() || this.defaultFast(c, input.model.trim());
    if (!known(fastModel)) throw new ModelsError(422, `${c.label} doesn't list ${fastModel}.`);
    // A custom server model the list doesn't have yet joins the list (with the custom price).
    if (def.customPrice && !c.lockedByEnv) {
      const missing = [input.model, fastModel].filter((id, i, a) => a.indexOf(id) === i && !findCatalogModel(c.provider, id, c.models));
      if (missing.length) {
        await updateModelConnection(this.deps.db, c.id, { modelsCache: [...c.models, ...missing.map((id) => this.unknownModel(c, id))] }, this.now());
        await this.refresh();
      }
    }
    const selection = { connectionId: c.id, model: input.model.trim(), fastModel };
    await this.saveState({ selection });
    this.changed();
    const result = await this.runCheck(this.must(c.id), selection.model, selection.fastModel, { fallback: true });
    return { ...result, selection: this.selection() ?? selection };
  }

  /** Re-check the current selection. */
  async check(): Promise<CheckResult> {
    const sel = this.selection();
    if (!sel) throw new ModelsError(409, "No model is selected yet.");
    return this.runCheck(this.must(sel.connectionId), sel.model, sel.fastModel, { fallback: true });
  }

  /** At boot: check the selection without blocking startup. */
  checkInBackground(): void {
    const sel = this.selection();
    if (!sel) return;
    // Not the owner's retry: a ChatGPT plan paused by its usage limit isn't asked again at startup.
    if (this.planStatus()?.status === "usage_limit") return;
    void this.runCheck(this.must(sel.connectionId), sel.model, sel.fastModel, { fallback: false })
      .then((r) => this.deps.log?.[r.ok ? "info" : "warn"]({ model: sel.model, ok: r.ok, error: r.error }, "model check at startup"))
      .catch((err) => this.deps.log?.warn({ err: String(err) }, "model check at startup failed"));
  }

  private async setStatus(c: Conn, status: ConnectionStatus, error: string | null): Promise<void> {
    if (c.lockedByEnv) this.setEnvStatus(c.id, status, error);
    else await updateModelConnection(this.deps.db, c.id, { status, error, ...(status !== "checking" && { checkedAt: this.now() }) }, this.now());
    await this.refresh();
    this.changed();
  }

  private setEnvStatus(id: string, status: ConnectionStatus, error: string | null) {
    this.envStatus.set(id, { status, error, checkedAt: status === "checking" ? (this.envStatus.get(id)?.checkedAt ?? null) : this.now() });
    const c = this.find(id);
    if (c) Object.assign(c, { status, error, checkedAt: this.envStatus.get(id)!.checkedAt });
  }

  private secretsOf(c: Conn): string[] {
    if (c.provider === "chatgpt") return [c.fields.accessToken, c.fields.refreshToken, c.fields.idToken].filter((v): v is string => Boolean(v));
    return Object.entries(c.fields)
      .filter(([k]) => isSecretField(providerDef(c.provider), k))
      .map(([, v]) => v);
  }

  /** The connection's smaller model to offer when the selected one fails. */
  private fallbackModel(c: Conn, model: string, fast: string): string | undefined {
    if (fast && fast !== model) return fast;
    const def = providerDef(c.provider);
    const rec = def?.recommended?.fast;
    if (rec && rec !== model && findCatalogModel(c.provider, rec, c.models)) return rec;
    if ((c.provider === "anthropic" || (c.provider === "bedrock" && isBedrockClaudeModel(model))) && model !== ROUTES.classify.model) return ROUTES.classify.model;
    const priced = c.models.filter((m) => m.id !== model && m.price && m.price.input > 0).sort((a, b) => a.price!.input - b.price!.input);
    return priced[0]?.id;
  }

  private async probe(c: Conn, model: string, ms: number): Promise<{ ok: true } | { ok: false; failure: ReturnType<typeof classifyFailure> }> {
    try {
      // The owner asked for this check: on a paused ChatGPT plan it is the owner's retry.
      await asOwner(() => probeModel(this.clientFor(c, model, model), AbortSignal.timeout(ms)));
      return { ok: true };
    } catch (err) {
      return { ok: false, failure: classifyFailure(err) };
    }
  }

  private async runCheck(c: Conn, model: string, fast: string, opts: { fallback: boolean }): Promise<CheckResult> {
    const started = Date.now();
    // A paused ChatGPT plan stays paused (background work keeps seeing it) until this check succeeds.
    if (!(c.provider === "chatgpt" && c.status === "usage_limit")) await this.setStatus(c, "checking", c.error);
    const first = await this.probe(c, model, this.timeoutMs);
    if (first.ok || first.failure.busy) {
      await this.setStatus(this.must(c.id), "ok", null);
      return { ok: true };
    }
    const error = failureText(c.label, first.failure, this.secretsOf(c), c.provider === "chatgpt" ? "" : undefined);
    // ChatGPT plan: the usage limit and sign-in problems are states of their own, with no smaller model to offer.
    if (c.provider === "chatgpt" && (/subscription_sharing_usage_limit_exceeded/.test(error) || /signed out of ChatGPT|Enable ChatGPT plan usage/.test(error))) {
      const fresh = this.must(c.id);
      const status: ConnectionStatus = /usage_limit_exceeded/.test(error) ? "usage_limit" : fresh.fields.refreshToken ? "error" : "needs_signin";
      await this.setStatus(fresh, status, error);
      return { ok: false, error };
    }
    let fallback: CheckResult["fallback"];
    // The whole check stays within the timeout: no fallback after a timeout or a rejected key.
    const left = this.timeoutMs - (Date.now() - started);
    const alt = opts.fallback && !first.failure.auth && !first.failure.timeout && left >= Math.min(3_000, this.timeoutMs / 4) ? this.fallbackModel(c, model, fast) : undefined;
    if (alt) {
      const second = await this.probe(c, alt, left);
      if (second.ok || second.failure.busy) fallback = { model: alt, name: this.modelName(c, alt) };
    }
    await this.setStatus(this.must(c.id), "error", error);
    return { ok: false, error, ...(fallback && { fallback }) };
  }

  /** `set_chat_model` / the chat model picker: changes the main model of a Claude selection. */
  async setChatModel(model: string): Promise<string> {
    const sel = this.selection();
    if (!sel) throw new ModelsError(409, "No model is selected yet. Connect one under Connectors → Models.");
    const c = this.must(sel.connectionId);
    if (!this.claudeSelection(c, sel)) throw new ModelsError(409, `The chat model choice applies to Claude models; ${c.label} uses its selected model.`);
    if (this.env.STEWARD_CHAT_MODEL) throw new ModelsError(409, "STEWARD_CHAT_MODEL in the server environment fixes the chat model; change it there.");
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]{2,199}$/.test(model.trim())) throw new ModelsError(422, "Expected a Claude model id like claude-sonnet-5-5.");
    let id = model.trim();
    // Bedrock: a bare Claude id joins the current main model's inference profile when the account has it.
    if (c.provider === "bedrock" && id.startsWith("claude-") && !sel.model.startsWith("claude-")) {
      const profiled = `${sel.model.slice(0, sel.model.length - bedrockBaseId(sel.model).length)}anthropic.${id}`;
      if (findCatalogModel(c.provider, profiled, c.models)?.id === profiled) id = profiled;
    }
    await this.saveState({ selection: { ...sel, model: id } });
    this.changed();
    return id;
  }

  /** What the chat model picker and `set_chat_model` show. */
  chatModelInfo(): { model: string; locked: boolean; applies: boolean; provider: string } {
    const sel = this.selection();
    const c = sel ? this.find(sel.connectionId) : undefined;
    return { model: sel?.model ?? DEFAULT_CHAT_MODEL, locked: Boolean(this.env.STEWARD_CHAT_MODEL), applies: this.claudeSelection(c, sel), provider: c?.provider ?? "none" };
  }

  // ---------- runtime ----------
  private priceFor(c: Conn, id: string): ModelPrice | null {
    const listed = findCatalogModel(c.provider, id, c.models);
    if (listed?.price) return listed.price;
    return null;
  }

  private visionFor(c: Conn, id: string): boolean {
    const m = findCatalogModel(c.provider, id, c.models) ?? findCatalogModel(c.provider, id);
    if (m) return m.input.includes("image") && c.fields.images !== "off";
    return c.fields.images !== "off";
  }

  /** A client for one connection with the given main and fast models. */
  clientFor(c: Conn, main: string, fast: string): ClaudeClient {
    const f = c.fields;
    if (c.provider === "chatgpt") {
      // The owner's ChatGPT plan: $0 per token here (spend caps don't apply), tokens still recorded.
      const free = { input: 0, output: 0 };
      return createClaudeClient({ kind: "chatgpt", label: c.label, model: main, fastModel: fast, prices: { main: free, fast: free }, vision: this.visionFor(c, main), fetch: this.plan.fetchFor(c.id) });
    }
    if (c.provider === "anthropic") return createClaudeClient({ kind: "anthropic", anthropicApiKey: f.apiKey || undefined, model: main, fastModel: fast });
    if (c.provider === "bedrock") {
      // Claude SDK when both models are Claude, else the Converse API (provider.ts decides).
      return createClaudeClient({
        kind: "bedrock",
        label: c.label,
        awsRegion: f.region || undefined,
        bedrockApiKey: f.apiKey || undefined,
        awsAccessKeyId: f.accessKeyId || undefined,
        awsSecretAccessKey: f.secretAccessKey || undefined,
        awsProfile: f.profile || undefined,
        model: main,
        fastModel: fast,
        prices: { main: this.priceFor(c, main) ?? undefined, fast: this.priceFor(c, fast) ?? undefined },
        vision: this.visionFor(c, main),
      });
    }
    return createClaudeClient({
      kind: c.provider,
      label: c.label,
      apiKey: f.apiKey || undefined,
      baseUrl: f.baseUrl || undefined,
      fields: f,
      model: main,
      fastModel: fast,
      prices: { main: this.priceFor(c, main) ?? undefined, fast: this.priceFor(c, fast) ?? undefined },
      customPrice: customPriceOf(f),
      vision: this.visionFor(c, main),
    });
  }

  /**
   * The client everything uses (rebuilt by index.ts after every change): the selection's
   * connection, plus a Claude API client for web research when the selection isn't the Claude API.
   */
  buildActive(): { client: ClaudeClient; error?: string; research?: ClaudeClient; label: string } {
    const sel = this.selection();
    const research = (): ClaudeClient | undefined => {
      const a = this.conns.find((c) => c.provider === "anthropic" && c.fields.apiKey);
      return a ? createClaudeClient({ kind: "anthropic", anthropicApiKey: a.fields.apiKey }) : undefined;
    };
    if (!sel) {
      // Nothing chosen yet: the Claude API with the SDK's own credentials (`ant auth login`), as before.
      const error = "Connect an AI model under Connectors → Models.";
      try {
        return { client: createClaudeClient({ kind: "anthropic", model: DEFAULT_CHAT_MODEL, fastModel: ROUTES.classify.model }), error, label: "Not configured" };
      } catch {
        return { client: unavailableClient(error), error, label: "Not configured" };
      }
    }
    const c = this.must(sel.connectionId);
    try {
      const client = this.clientFor(c, sel.model, sel.fastModel);
      const status = this.statusOf(c);
      const error =
        status === "needs_key"
          ? `Add the API key for ${c.label}.`
          : status === "needs_signin"
            ? "You're signed out of ChatGPT. Sign in again with Continue with ChatGPT under Connectors → Models."
            : status === "usage_limit"
              ? (c.error ?? "ChatGPT usage limit reached · Manage usage: https://chatgpt.com/settings/usage")
              : c.provider === "chatgpt" && c.fields.planUsage === "off"
                ? "ChatGPT plan usage isn't enabled. Under Connectors → Models, choose Enable ChatGPT plan usage."
                : status === "error"
                  ? (c.error ?? `${c.label} failed its last check.`)
                  : undefined;
      return { client, ...(error && { error }), ...(c.provider !== "anthropic" && { research: research() }), label: `${c.label} · ${this.modelName(c, sel.model)}` };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { client: unavailableClient(error), error, research: research(), label: c.label };
    }
  }

  /** Field values (secrets included; server-side only) of the selected connection for a provider, else its first one. */
  fieldsFor(provider: string): Record<string, string> | undefined {
    const sel = this.selection();
    const chosen = sel ? this.find(sel.connectionId) : undefined;
    const c = chosen?.provider === provider ? chosen : this.conns.find((x) => x.provider === provider);
    return c ? { ...c.fields } : undefined;
  }

  /** The selection's chat model for Claude connections (agent.ts `chatModel`); undefined for others. */
  chatModel(): string | undefined {
    const sel = this.selection();
    const c = sel ? this.find(sel.connectionId) : undefined;
    return sel && this.claudeSelection(c, sel) ? sel.model : undefined;
  }

  /** True when a model is selected and its last check is ok, unchecked or still running (setup step). */
  ready(): boolean {
    const sel = this.selection();
    const c = sel ? this.find(sel.connectionId) : undefined;
    if (!c) return false;
    const s = this.statusOf(c);
    return s === "ok" || s === "unchecked" || s === "checking" || s === "usage_limit";
  }

  // ---------- ChatGPT plan ("Continue with ChatGPT") ----------

  private chatgptConn(): Conn | undefined {
    return this.conns.find((c) => c.provider === "chatgpt" && !c.lockedByEnv);
  }

  /** The authorize URL for Continue with ChatGPT (`consent`: enable plan usage after a decline). */
  async chatgptStart(opts: { newAccount?: boolean; consent?: boolean; sameMachine?: boolean } = {}): Promise<{ url: string }> {
    const existing = this.chatgptConn();
    return this.plan.start({
      ...opts,
      ...(existing?.fields.idToken && !opts.newAccount && { idTokenHint: existing.fields.idToken }),
      onCallback: async (url) => void (await this.chatgptFinish(url)),
    });
  }

  /** The pasted callback address → the ChatGPT connection (created, or the existing one signed in again). */
  async chatgptFinish(url: string): Promise<ModelConnection> {
    let done;
    try {
      done = await this.plan.finish(url);
    } catch (err) {
      if (err instanceof ChatGptSignInError) throw new ModelsError(422, err.message);
      throw err;
    }
    const def = providerDef("chatgpt")!;
    const at = this.now();
    let id = this.chatgptConn()?.id;
    const fieldsEnc = encryptJson(this.deps.secret, done.fields);
    const label = done.email ? `ChatGPT (${done.email})`.slice(0, LABEL_MAX) : def.label;
    if (id) {
      await updateModelConnection(this.deps.db, id, { fieldsEnc, label, status: done.planUsage ? "unchecked" : "error", error: done.planUsage ? null : "ChatGPT plan usage wasn't allowed at sign-in.", checkedAt: at }, at);
    } else {
      const row = await createModelConnection(this.deps.db, { provider: "chatgpt", label, fieldsEnc, status: done.planUsage ? "unchecked" : "error", error: done.planUsage ? null : "ChatGPT plan usage wasn't allowed at sign-in.", modelsCache: [], modelsSource: "catalog" }, at);
      id = row.id;
    }
    await this.refresh();
    // The account's models (the live list decides the defaults); a failure keeps the sign-in.
    if (done.planUsage) {
      try {
        const models = await this.planModels(id);
        await updateModelConnection(this.deps.db, id, { modelsCache: models, modelsSource: "account", status: "ok", error: null, checkedAt: this.now() }, this.now());
      } catch (err) {
        this.deps.log?.warn({ err: err instanceof Error ? err.message : String(err) }, "chatgpt: model list after sign-in failed");
        await updateModelConnection(this.deps.db, id, { error: err instanceof Error ? err.message : String(err) }, this.now());
      }
      await this.refresh();
    }
    this.changed();
    return this.toView(this.must(id));
  }

  private async planModels(id: string): Promise<CatalogModel[]> {
    try {
      return await this.plan.listModels(id);
    } catch (err) {
      throw new ModelsError(422, err instanceof Error ? err.message : String(err));
    }
  }

  /** Sign out: revoke, clear the tokens (registration kept). `revoked` false = remote revocation not confirmed. */
  async chatgptSignOut(id: string): Promise<{ connection: ModelConnection; revoked: boolean }> {
    const c = this.must(id);
    if (c.provider !== "chatgpt") throw new ModelsError(422, "That isn't a ChatGPT connection.");
    const revoked = await this.plan.revoke(c.fields);
    await updateModelConnection(this.deps.db, id, { fieldsEnc: encryptJson(this.deps.secret, clearedTokens(c.fields)), status: "needs_signin", error: revoked ? null : "Signed out here; ChatGPT didn't confirm the sign-out. You can disconnect Steward in ChatGPT Settings." }, this.now());
    await this.refresh();
    this.changed();
    return { connection: this.toView(this.must(id)), revoked };
  }

  /** The one-time welcome was dismissed (remembered with the registration). */
  async chatgptWelcomeSeen(): Promise<void> {
    await this.plan.markWelcomeSeen();
    this.planWelcomeSeen = true;
    this.changed();
  }

  /** The selected ChatGPT connection's status (failure alerts), else null. */
  planStatus(): { status: ConnectionStatus; error: string | null } | null {
    const sel = this.selection();
    const c = sel ? this.find(sel.connectionId) : undefined;
    return c?.provider === "chatgpt" ? { status: this.statusOf(c), error: c.error } : null;
  }

  /** Background work can't start on the selection now (ChatGPT usage-limit pause): the reason, else null. */
  pausedReason(): string | null {
    const sel = this.selection();
    const c = sel ? this.find(sel.connectionId) : undefined;
    return c?.provider === "chatgpt" ? this.plan.pausedReason(c.id) : null;
  }

  // ---------- decisions ----------
  private deciderFor(choice: { source: DecisionSource; connectionId?: string; model?: string }, base: LlmDeps): DeciderOptions {
    const opts: DeciderOptions = { source: choice.source, naceApiKey: this.naceKey() };
    if (choice.source === "model" && choice.connectionId && choice.model) {
      const c = this.find(choice.connectionId);
      if (c) opts.model = { deps: { ...base, client: this.clientFor(c, choice.model, choice.model) }, name: `${c.provider}:${choice.model}` };
    }
    return opts;
  }

  /** The decider for background work: the chosen source, then the selection's fast model, then 0.5. */
  decider(base: LlmDeps, onError?: (d: string, e: unknown) => void): Decider {
    return createDecider(base, { ...this.deciderFor(this.state.decisions ?? { source: "auto" }, base), onError });
  }

  /** Save the decision model choice after one tiny decision check (422 with the reason, nothing saved). */
  async setDecisions(input: { source: DecisionSource; connectionId?: string; model?: string }): Promise<DecisionChoice> {
    if (!["auto", "nace", "model"].includes(input.source)) throw new ModelsError(422, "Choose auto, Nace or a model.");
    const choice: State["decisions"] = { source: input.source };
    const base: LlmDeps = { db: this.deps.db, client: this.buildActive().client, dailyBudgetUsd: this.deps.dailyBudgetUsd?.() };
    let decider: Decider | undefined;
    if (input.source === "model") {
      if (!input.connectionId || !input.model) throw new ModelsError(422, "Choose the connection and model to decide with.");
      const c = this.must(input.connectionId);
      if (!findCatalogModel(c.provider, input.model, c.models) && !providerDef(c.provider)?.customPrice) throw new ModelsError(422, `${c.label} doesn't list ${input.model}.`);
      Object.assign(choice, { connectionId: c.id, model: input.model });
      decider = new ModelDecider({ ...base, client: this.clientFor(c, input.model, input.model) }, `${c.provider}:${input.model}`);
    } else if (input.source === "nace") {
      const key = this.naceKey();
      if (!key) throw new ModelsError(422, "Add your Nace API key first (Connectors → Nace).");
      decider = new NaceDecider(key);
    } else {
      const key = this.naceKey();
      decider = key ? new NaceDecider(key) : this.selection() ? new ModelDecider(base, "fast-model") : undefined;
    }
    if (decider) {
      try {
        const p = await Promise.race([
          decider.yes("Is this a connection test?", { kind: "check", n: 1 }),
          new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })), this.timeoutMs)),
        ]);
        if (!Number.isFinite(p)) throw new Error("no probability in the answer");
      } catch (err) {
        const c = choice.connectionId ? this.find(choice.connectionId) : undefined;
        const label = c?.label ?? (input.source === "auto" && !this.naceKey() ? "The fast model" : "Nace");
        throw new ModelsError(422, failureText(label, classifyFailure(err), c ? this.secretsOf(c) : [this.naceKey() ?? ""], c?.provider === "chatgpt" ? "" : undefined));
      }
    }
    await this.saveState({ decisions: choice });
    this.changed();
    return this.decisions();
  }
}

/**
 * Keys for other features (embeddings, voice): the key and API base of a provider's active
 * (non-removed) connection, newest saved one first, else its environment variable. Null when the
 * provider has none. `secret` defaults to APP_SECRET from the environment.
 */
export async function connectionKeyFor(db: DB, provider: string, secret = process.env.APP_SECRET ?? ""): Promise<{ apiKey?: string; baseUrl?: string } | null> {
  const def = providerDef(provider);
  const rows = await db.select().from(modelConnections).where(and(isNull(modelConnections.removedAt)));
  const mine = rows.filter((r) => r.provider === provider).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  for (const r of mine) {
    try {
      const fields = r.fieldsEnc ? decryptJson<Record<string, string>>(secret, r.fieldsEnc) : {};
      const baseUrl = def?.baseUrl?.(fields);
      if (fields.apiKey || baseUrl) return { ...(fields.apiKey && { apiKey: fields.apiKey }), ...(baseUrl && { baseUrl }) };
    } catch {
      // unreadable (APP_SECRET changed): try the next one
    }
  }
  const envKey = def?.envKey ? process.env[def.envKey] : undefined;
  if (envKey) {
    const baseUrl = def?.baseUrl?.({ apiKey: envKey });
    return { apiKey: envKey, ...(baseUrl && { baseUrl }) };
  }
  return null;
}
