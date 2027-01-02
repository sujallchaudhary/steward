/**
 * Pure helpers for the model picker and connection screens (no React): price and context
 * formatting, search, provider filter, sorting (recommended first, or cheapest first for the
 * quick-decision model) and grouping by connection. Unit-tested in apps/web/test/models.test.ts.
 */
import type { CatalogModel, ConnectionStatus, ModelConnection, ModelPrice, ModelSelection, ProviderEntry } from "./api.ts";

/** One price figure in USD per 1M tokens: "$4", "$2.50", "$0.10", "$0.035". */
export function perM(n: number): string {
  if (n === 0) return "$0";
  if (Number.isInteger(n)) return `$${n}`;
  if (n >= 0.1) return `$${n.toFixed(2)}`;
  // Sub-dime prices keep two significant digits ($0.035, $0.0075) and drop trailing zeros ($0.05).
  return `$${Number(n.toPrecision(2))}`;
}

/** "Your plan" (ChatGPT plan usage), "Free", "Unknown" or "$in / $out" (per 1M tokens). */
export function formatPrice(price: ModelPrice | null, free?: boolean, plan?: boolean): string {
  if (plan) return "Your plan";
  if (free || (price && price.input === 0 && price.output === 0)) return "Free";
  if (!price) return "Unknown";
  return `${perM(price.input)} / ${perM(price.output)}`;
}

/** formatPrice with the unit, for sentences: "$4 / $20 per 1M tokens", "Free", "Price unknown". */
export function priceSentence(price: ModelPrice | null, free?: boolean, plan?: boolean): string {
  if (plan) return "Included in your ChatGPT plan (counts toward its limits)";
  const p = formatPrice(price, free);
  if (p === "Free") return "Free";
  if (p === "Unknown") return "Price unknown";
  return `${p} per 1M tokens`;
}

/** Context window: 200000 → "200K", 1048576 → "1M", 2000000 → "2M", null → null. */
export function formatContext(n: number | null | undefined): string | null {
  if (!n || n <= 0) return null;
  if (n >= 1_000_000) {
    const m = n / (n % 1_000_000 === 0 ? 1_000_000 : 1_048_576);
    return `${Number(m.toFixed(1))}M`;
  }
  if (n >= 1000) return `${Math.round(n / (n % 1000 === 0 ? 1000 : 1024))}K`;
  return String(n);
}

/** A rough cost per token for sorting: 3 parts input to 1 part output. Unknown prices sort last. */
export function blendedPrice(m: Pick<CatalogModel, "price" | "free">): number {
  if (m.free) return 0;
  if (!m.price) return Number.POSITIVE_INFINITY;
  return (3 * m.price.input + m.price.output) / 4;
}

export type SortMode = "recommended" | "cheap";

/**
 * recommended: the recommended main model, then the recommended fast model, then the rest in
 * catalog order. cheap (quick decisions, fast-model choice): the recommended fast model, then
 * cheapest first (free first, unknown prices last). Both are stable.
 */
export function sortModels(models: CatalogModel[], mode: SortMode = "recommended"): CatalogModel[] {
  const rank = (m: CatalogModel) =>
    mode === "recommended" ? (m.recommended === "main" ? 0 : m.recommended === "fast" ? 1 : 2) : m.recommended === "fast" ? 0 : 1;
  return models
    .map((m, i) => ({ m, i }))
    .sort((a, b) => rank(a.m) - rank(b.m) || (mode === "cheap" ? blendedPrice(a.m) - blendedPrice(b.m) : 0) || a.i - b.i)
    .map((x) => x.m);
}

/** Every search word must appear in the model name, id, provider or connection label (case-insensitive). */
export function matchesQuery(m: CatalogModel, haystackExtra: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = `${m.name} ${m.id} ${haystackExtra}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** "a" or "an" before a word, by its first letter ("an OpenRouter key", "a Groq key"). */
export const article = (word: string) => (/^[aeiou]/i.test(word) ? "an" : "a");

export const providerLabel = (providers: ProviderEntry[] | undefined, id: string) => providers?.find((p) => p.id === id)?.label ?? id;

export interface ModelGroup {
  connection: ModelConnection;
  providerLabel: string;
  models: CatalogModel[];
  /** True when this group holds the active selection. */
  selected: boolean;
}

export interface GroupOptions {
  query?: string;
  /** Provider id filter ("all" or undefined = every provider). */
  provider?: string;
  mode?: SortMode;
  /** Only this connection (the fast-model choice must come from the main model's connection). */
  connectionId?: string;
  selection?: ModelSelection | null;
}

const statusOrder = (s: ConnectionStatus) => (s === "ok" ? 0 : s === "unchecked" || s === "checking" ? 1 : 2);

/**
 * The picker's list: models filtered by search and provider, grouped by connection. The selected
 * connection comes first, then working ones, then those needing attention; empty groups are dropped.
 */
export function groupModels(connections: ModelConnection[], providers: ProviderEntry[] | undefined, opts: GroupOptions = {}): ModelGroup[] {
  const { query = "", provider, mode = "recommended", connectionId, selection } = opts;
  return connections
    .filter((c) => (!provider || provider === "all" || c.provider === provider) && (!connectionId || c.id === connectionId))
    .map((c, i) => {
      const label = providerLabel(providers, c.provider);
      const extra = `${label} ${c.label} ${c.provider}`;
      const models = sortModels(
        c.models.filter((m) => matchesQuery(m, extra, query)),
        mode,
      );
      return { group: { connection: c, providerLabel: label, models, selected: selection?.connectionId === c.id }, i };
    })
    .filter((x) => x.group.models.length > 0)
    .sort((a, b) => Number(b.group.selected) - Number(a.group.selected) || statusOrder(a.group.connection.status) - statusOrder(b.group.connection.status) || a.i - b.i)
    .map((x) => x.group);
}

/** Provider filter chips: one per provider that has a connection, in connection order, with model counts. */
export function providerChips(connections: ModelConnection[], providers: ProviderEntry[] | undefined): Array<{ id: string; label: string; count: number }> {
  const out: Array<{ id: string; label: string; count: number }> = [];
  for (const c of connections) {
    const hit = out.find((x) => x.id === c.provider);
    if (hit) hit.count += c.models.length;
    else out.push({ id: c.provider, label: providerLabel(providers, c.provider), count: c.models.length });
  }
  return out;
}

export const findModel = (c: ModelConnection | undefined, id: string | undefined): CatalogModel | undefined => (c && id ? c.models.find((m) => m.id === id) : undefined);
/** The model's display name, or its id when the connection doesn't know it. */
export const modelName = (c: ModelConnection | undefined, id: string): string => findModel(c, id)?.name ?? id;

/** The model a new connection starts on: the provider's recommendation if listed, else the first supported model. */
export function defaultModels(c: ModelConnection, p: ProviderEntry | undefined): { main: string; fast: string } | null {
  if (!c.models.length) return null;
  const has = (id: string | undefined) => (id && c.models.some((m) => m.id === id) ? id : undefined);
  const main = has(p?.recommended?.main) ?? c.models.find((m) => m.recommended === "main")?.id ?? sortModels(c.models)[0]!.id;
  const fast = has(p?.recommended?.fast) ?? c.models.find((m) => m.recommended === "fast")?.id ?? sortModels(c.models, "cheap")[0]?.id ?? main;
  return { main, fast };
}

export const STATUS_TEXT: Record<ConnectionStatus, { tone: "good" | "warn" | "bad" | "neutral" | "info"; text: string }> = {
  ok: { tone: "good", text: "Connected" },
  unchecked: { tone: "neutral", text: "Not checked yet" },
  checking: { tone: "info", text: "Checking…" },
  error: { tone: "bad", text: "Needs attention" },
  needs_key: { tone: "warn", text: "Needs a key" },
  usage_limit: { tone: "warn", text: "Usage limit reached" },
  needs_signin: { tone: "warn", text: "Signed out" },
};

export const needsAttention = (c: ModelConnection) => c.status === "error" || c.status === "needs_key" || c.status === "needs_signin";

/** Group providers for the "Add connection" list: popular, more, local; search matches label, id and blurb. */
export function providerSections(providers: ProviderEntry[], query = ""): Array<{ id: ProviderEntry["group"]; title: string; items: ProviderEntry[] }> {
  const q = query.trim().toLowerCase();
  const hit = (p: ProviderEntry) => !q || `${p.label} ${p.id} ${p.blurb}`.toLowerCase().includes(q);
  const titles = { popular: "Popular", more: "More providers", local: "On your own computer or server" } as const;
  return (["popular", "more", "local"] as const)
    .map((g) => ({ id: g, title: titles[g], items: providers.filter((p) => p.group === g && hit(p)) }))
    .filter((s) => s.items.length > 0);
}

/** The body for a key-format hint, or null when there's nothing worth checking yet (too short, or no key field). */
export function keyHintRequest(provider: ProviderEntry | undefined, apiKey: string): { provider: string; apiKey: string } | null {
  const key = apiKey.trim();
  if (!provider || key.length < 8) return null;
  if (!provider.fields.some((f) => f.key === "apiKey" && f.type === "secret")) return null;
  return { provider: provider.id, apiKey: key };
}

/** A trailing-edge debounce with cancel (key hints wait until typing pauses). */
export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): ((...args: A) => void) & { cancel: () => void } {
  let t: ReturnType<typeof setTimeout> | undefined;
  const run = (...args: A) => {
    if (t !== undefined) clearTimeout(t);
    t = setTimeout(() => {
      t = undefined;
      fn(...args);
    }, ms);
  };
  run.cancel = () => {
    if (t !== undefined) clearTimeout(t);
    t = undefined;
  };
  return run;
}
