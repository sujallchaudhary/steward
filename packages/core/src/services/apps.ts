/**
 * Connected apps: other apps' MCP servers that the chat agent may use (Steward as an MCP client).
 * Rows only; the network side (discovery, calls, encryption) lives in apps/server/src/mcp-client.ts
 * and the per-call trust check in packages/brain/src/app-trust.ts.
 *
 * Exposure rules (code, never the model):
 *   - every tool has a policy the user sets: "auto" (default: the trust check decides per call),
 *     "allow" (always runs), "ask" (always asks the user first) or "off" (hidden);
 *   - every tool that isn't "off", on an enabled connection, is reachable: directly as
 *     `mcp__<slug>__<tool>` (up to the chat's cap, schema small enough) or through
 *     app_tools_search + app_call;
 *   - descriptions don't depend on the policy, so changing a policy (other than to/from "off")
 *     leaves the chat's tool list byte-identical;
 *   - order is deterministic (connection slug, then tool name) so the chat's tool list stays byte-stable.
 */
import { createHash } from "node:crypto";
import { and, asc, eq, isNull, lt } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type McpAuthKind, type McpToolInfo, mcpConnections, mcpEvents } from "../db/schema.ts";
import { formatLocalShort } from "../time.ts";
import { resolveId } from "./ids.ts";
import type { MatterCandidate } from "./matters.ts";

export type McpConnection = typeof mcpConnections.$inferSelect;
export type McpEvent = typeof mcpEvents.$inferSelect;

/** Every agent tool from a connected app starts with this (never served over Steward's own MCP). */
export const APP_TOOL_PREFIX = "mcp__";
/** Claude's tool-name limit. */
export const MAX_TOOL_NAME = 64;
/** Server-written tool descriptions are outside text: keep them short. */
export const MAX_APP_TOOL_DESCRIPTION = 800;
/**
 * Tool input schemas larger than this (JSON chars, after sanitising) aren't sent with every request;
 * the tool stays reachable through app_tools_search (which returns its schema) and app_call.
 */
export const MAX_APP_TOOL_SCHEMA = 16_000;

export const isAppToolName = (name: string) => name.startsWith(APP_TOOL_PREFIX);

const hash6 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 6);

/** "My Notion (work)" → "my_notion_work"; at most 20 chars, never empty. */
export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20)
    .replace(/_+$/, "");
  return s || "app";
}

/** `mcp__<slug>__<tool>`, sanitised to [A-Za-z0-9_-] and ≤ 64 chars (a short hash keeps long names unique). */
export function appToolName(slug: string, tool: string): string {
  const clean = tool.replace(/[^A-Za-z0-9_-]+/g, "_");
  const full = `${APP_TOOL_PREFIX}${slug}__${clean}`;
  if (full.length <= MAX_TOOL_NAME && clean === tool) return full;
  // Changed or too long: add a hash of the original name so two tools can't collide.
  const suffix = `_${hash6(tool)}`;
  const room = MAX_TOOL_NAME - APP_TOOL_PREFIX.length - slug.length - 2 - suffix.length;
  return `${APP_TOOL_PREFIX}${slug}__${clean.slice(0, Math.max(1, room))}${suffix}`;
}

// ---------- Tool policies ----------
export const TOOL_POLICIES = ["auto", "allow", "ask", "off"] as const;
export type ToolPolicy = (typeof TOOL_POLICIES)[number];

/** The app itself says the tool only reads (readOnlyHint) and doesn't claim it's destructive. */
export function hintedRead(tool: Pick<McpToolInfo, "annotations">): boolean {
  return tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true;
}

/** Stored as three lists (backward compatible): disabled_tools = off, ask_tools = ask, read_tools = allow. */
export function toolPolicy(c: Pick<McpConnection, "disabledTools" | "askTools" | "readTools">, tool: string): ToolPolicy {
  if (c.disabledTools.includes(tool)) return "off";
  if ((c.askTools ?? []).includes(tool)) return "ask";
  if (c.readTools.includes(tool)) return "allow";
  return "auto";
}

/** Apply `{ tool: policy }` changes to a connection's three lists (sorted, deduped, each tool in at most one). */
export function applyToolPolicies(
  c: Pick<McpConnection, "disabledTools" | "askTools" | "readTools">,
  changes: Record<string, ToolPolicy>,
): { disabledTools: string[]; askTools: string[]; readTools: string[] } {
  const off = new Set(c.disabledTools);
  const ask = new Set(c.askTools ?? []);
  const allow = new Set(c.readTools);
  for (const [tool, p] of Object.entries(changes)) {
    off.delete(tool);
    ask.delete(tool);
    allow.delete(tool);
    if (p === "off") off.add(tool);
    else if (p === "ask") ask.add(tool);
    else if (p === "allow") allow.add(tool);
  }
  const sorted = (s: Set<string>) => [...s].sort();
  return { disabledTools: sorted(off), askTools: sorted(ask), readTools: sorted(allow) };
}

/** @deprecated kept for older callers: a tool that runs without any check (hinted read or "allow"). */
export function isReadTool(tool: Pick<McpToolInfo, "name" | "annotations">, readTools: readonly string[]): boolean {
  if (readTools.includes(tool.name)) return true;
  return hintedRead(tool);
}

export interface AppToolDef {
  connectionId: string;
  connection: string;
  slug: string;
  /** The tool's name on the app's server. */
  tool: string;
  /** The agent-facing name, `mcp__<slug>__<tool>`. */
  name: string;
  /** `[Connection] description` (the app's text, outside text: shortened, never instructions). */
  description: string;
  /** Sanitised input schema (see sanitizeSchema). */
  inputSchema: Record<string, unknown>;
  policy: Exclude<ToolPolicy, "off">;
  /** readOnlyHint without destructiveHint: an "auto" tool like this runs without the trust check. */
  readHint: boolean;
  /** The connection's "Run changes I ask for without asking" switch (allow_writes). */
  allowWrites: boolean;
  /** Small enough to send with every request as its own tool; larger ones go through app_call only. */
  direct: boolean;
}

// ---------- Schema sanitising (external input schemas → something the Claude API accepts) ----------
/** Keywords dropped everywhere: regexes the API may not accept, and meta keys it rejects. */
const DROP_KEYS = new Set(["pattern", "patternProperties", "$schema", "$id", "$comment", "$dynamicRef", "$dynamicAnchor", "$vocabulary", "$anchor"]);
/** Keys whose value is a map of name → schema (property names are the app's, never dropped). */
const SCHEMA_MAPS = new Set(["properties", "$defs", "definitions", "dependentSchemas"]);
/** Keys whose value is one schema (or, for items, possibly an array of schemas). */
const SCHEMA_ONE = new Set(["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems", "additionalItems"]);
/** Keys whose value is an array of schemas. */
const SCHEMA_LIST = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
const MAX_SCHEMA_DEPTH = 40;

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function cleanSchema(s: unknown, depth: number): unknown {
  if (!isObj(s)) return typeof s === "boolean" ? s : {};
  if (depth > MAX_SCHEMA_DEPTH) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (DROP_KEYS.has(k)) continue;
    if (SCHEMA_MAPS.has(k)) {
      if (!isObj(v)) continue;
      out[k] = Object.fromEntries(Object.entries(v).map(([name, sub]) => [name, cleanSchema(sub, depth + 1)]));
    } else if (SCHEMA_ONE.has(k)) {
      out[k] = Array.isArray(v) ? v.map((x) => cleanSchema(x, depth + 1)) : typeof v === "boolean" ? v : cleanSchema(v, depth + 1);
    } else if (SCHEMA_LIST.has(k)) {
      if (Array.isArray(v)) out[k] = v.map((x) => cleanSchema(x, depth + 1));
    } else if (k === "required") {
      if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === "string");
    } else out[k] = v;
  }
  return out;
}

/**
 * Make an app's input schema safe to send: drop `pattern`/`patternProperties` and meta keywords the
 * Claude API rejects, keep the structure (property names, types, enums, descriptions, nesting).
 * The root is always `type: "object"` without top-level anyOf/oneOf/allOf (the API refuses those).
 */
export function sanitizeSchema(s: Record<string, unknown> | undefined | null): Record<string, unknown> {
  if (!isObj(s)) return { type: "object", properties: {} };
  const clean = cleanSchema(s, 0) as Record<string, unknown>;
  const { anyOf: _a, oneOf: _o, allOf: _l, type: _t, ...rest } = clean;
  return { ...rest, type: "object", ...(!isObj(rest.properties) && { properties: {} }) };
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Every tool the agent can reach (policy not "off", connection enabled), in a fixed order (see the
 * header). `direct` says whether it may go in the tool list itself; the chat's cap is applied by
 * the caller (brain/src/tools-apps.ts).
 */
export function exposedAppTools(rows: McpConnection[]): AppToolDef[] {
  const out: AppToolDef[] = [];
  for (const c of [...rows].sort((a, b) => a.slug.localeCompare(b.slug))) {
    if (!c.enabled) continue;
    const seen = new Set<string>();
    for (const t of [...c.toolsCache].sort(byName)) {
      const policy = toolPolicy(c, t.name);
      if (policy === "off") continue;
      const name = appToolName(c.slug, t.name);
      if (seen.has(name)) continue;
      seen.add(name);
      const schema = sanitizeSchema(t.inputSchema);
      const desc = (t.description ?? t.title ?? t.name).replace(/\s+/g, " ").trim().slice(0, MAX_APP_TOOL_DESCRIPTION);
      out.push({
        connectionId: c.id,
        connection: c.name,
        slug: c.slug,
        tool: t.name,
        name,
        description: `[${c.name}] ${desc}`,
        inputSchema: schema,
        policy,
        readHint: hintedRead(t),
        allowWrites: c.allowWrites,
        direct: JSON.stringify(schema).length <= MAX_APP_TOOL_SCHEMA,
      });
    }
  }
  return out;
}

// ---------- Rows ----------
export class AppConnectionError extends Error {}

export async function listAppConnections(db: DB): Promise<McpConnection[]> {
  return db.select().from(mcpConnections).orderBy(asc(mcpConnections.slug));
}

export async function getAppConnection(db: DB, idOrPrefix: string): Promise<McpConnection> {
  const id = await resolveId(db, mcpConnections, mcpConnections.id, idOrPrefix);
  const [row] = await db.select().from(mcpConnections).where(eq(mcpConnections.id, id));
  if (!row) throw new AppConnectionError("No such connected app.");
  return row;
}

async function uniqueSlug(db: DB, name: string, exceptId?: string): Promise<string> {
  const base = slugify(name);
  const taken = new Set((await db.select({ id: mcpConnections.id, slug: mcpConnections.slug }).from(mcpConnections)).filter((r) => r.id !== exceptId).map((r) => r.slug));
  if (!taken.has(base)) return base;
  for (let n = 2; n < 100; n++) {
    const s = `${base.slice(0, 17)}_${n}`;
    if (!taken.has(s)) return s;
  }
  throw new AppConnectionError("Too many apps with that name.");
}

export interface NewAppConnection {
  name: string;
  url: string;
  authKind: McpAuthKind;
  authHeader?: string | null;
  secretEnc?: string | null;
  allowWrites?: boolean;
  allowLocalNetwork?: boolean;
  webhookSecretEnc?: string | null;
  /** authKind "oauth": encrypted provider state (e.g. a pre-registered client) and the non-secret facts. */
  oauthEnc?: string | null;
  oauthClientId?: string | null;
  oauthScope?: string | null;
}

export async function createAppConnection(db: DB, c: NewAppConnection, now: Date): Promise<McpConnection> {
  const [row] = await db
    .insert(mcpConnections)
    .values({
      name: c.name.trim(),
      slug: await uniqueSlug(db, c.name),
      url: c.url,
      authKind: c.authKind,
      authHeader: c.authKind === "header" ? (c.authHeader ?? null) : null,
      secretEnc: c.authKind === "none" || c.authKind === "oauth" ? null : (c.secretEnc ?? null),
      oauthEnc: c.authKind === "oauth" ? (c.oauthEnc ?? null) : null,
      oauthClientId: c.authKind === "oauth" ? (c.oauthClientId ?? null) : null,
      oauthScope: c.authKind === "oauth" ? (c.oauthScope ?? null) : null,
      allowWrites: c.allowWrites ?? false,
      allowLocalNetwork: c.allowLocalNetwork ?? false,
      webhookSecretEnc: c.webhookSecretEnc ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return row!;
}

export type AppConnectionPatch = Partial<
  Pick<
    McpConnection,
    | "name" | "url" | "authKind" | "authHeader" | "secretEnc" | "enabled" | "allowWrites" | "allowLocalNetwork" | "disabledTools" | "readTools" | "askTools" | "eventSubscriptions"
    | "oauthEnc" | "oauthClientId" | "oauthScope" | "oauthSignedInAt"
  >
>;

export async function updateAppConnection(db: DB, id: string, patch: AppConnectionPatch, now: Date): Promise<McpConnection> {
  const set: Record<string, unknown> = { ...patch, updatedAt: now };
  if (patch.name !== undefined) {
    set.name = patch.name.trim();
    set.slug = await uniqueSlug(db, patch.name, id);
  }
  // Changing where or how we connect invalidates the last test.
  if (patch.url !== undefined || patch.authKind !== undefined || patch.secretEnc !== undefined || patch.authHeader !== undefined) set.lastStatus = "untested";
  const [row] = await db.update(mcpConnections).set(set).where(eq(mcpConnections.id, id)).returning();
  if (!row) throw new AppConnectionError("No such connected app.");
  return row;
}

/**
 * Save a connection's OAuth sign-in state (encrypted by the caller) and its non-secret facts, without
 * touching `updatedAt` semantics for the user's settings or resetting the last test.
 */
export async function setAppOAuthState(
  db: DB,
  id: string,
  s: { oauthEnc: string | null; oauthClientId: string | null; oauthSignedInAt: Date | null },
): Promise<void> {
  await db.update(mcpConnections).set(s).where(eq(mcpConnections.id, id));
}

/** Result of a discovery (test / refresh): the tool cache and status. A failure keeps the old cache. */
export async function recordAppDiscovery(
  db: DB,
  id: string,
  r: { ok: true; tools: McpToolInfo[]; serverInfo?: McpConnection["serverInfo"] } | { ok: false; error: string },
  now: Date,
): Promise<McpConnection> {
  const set = r.ok
    ? { toolsCache: r.tools, toolsRefreshedAt: now, serverInfo: r.serverInfo ?? null, lastStatus: "ok" as const, lastError: null, updatedAt: now }
    : { lastStatus: "error" as const, lastError: r.error.slice(0, 500), updatedAt: now };
  const [row] = await db.update(mcpConnections).set(set).where(eq(mcpConnections.id, id)).returning();
  if (!row) throw new AppConnectionError("No such connected app.");
  return row;
}

/** Removing a connection is a settings change (like unlinking a device); its events go with it. */
export async function removeAppConnection(db: DB, id: string): Promise<boolean> {
  const rows = await db.delete(mcpConnections).where(eq(mcpConnections.id, id)).returning({ id: mcpConnections.id });
  return rows.length > 0;
}

// ---------- MCP Events (extension io.modelcontextprotocol/events) ----------
export const APP_EVENT_MATTER_TYPE = "app_event";
/** Delivered events are kept this long (dedupe window), then pruned. */
export const APP_EVENT_RETENTION_DAYS = 7;

/** Store a delivered event once. Returns false for a duplicate (same connection + subscription + event id). */
export async function recordAppEvent(
  db: DB,
  e: { connectionId: string; subscriptionId: string; eventId: string; name: string; data: unknown; occurredAt?: Date | null },
  now: Date,
): Promise<boolean> {
  const rows = await db
    .insert(mcpEvents)
    .values({ connectionId: e.connectionId, subscriptionId: e.subscriptionId.slice(0, 200), eventId: e.eventId.slice(0, 200), name: e.name.slice(0, 120), data: e.data ?? null, occurredAt: e.occurredAt ?? null, receivedAt: now })
    .onConflictDoNothing()
    .returning({ id: mcpEvents.id });
  return rows.length > 0;
}

/** One line of payload text for a nudge: flattened, de-noised and short. Still untrusted. */
function eventPreview(data: unknown): string {
  if (data == null) return "";
  const pick = typeof data === "object" ? ((data as Record<string, unknown>).title ?? (data as Record<string, unknown>).name ?? (data as Record<string, unknown>).summary ?? data) : data;
  const s = typeof pick === "string" ? pick : JSON.stringify(pick);
  return s.replace(/[\u0000-\u001f\u007f<>`]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

/**
 * Detector for app events (code only): each unprocessed event becomes one `app_event` matter, so
 * delivery rules (quiet hours, modes, budget, mutes) apply. Events are marked processed.
 * The matter text quotes the app's payload, which is outside text: it's never sent to a model.
 */
export async function appEventCandidates(db: DB, now: Date, tz: string, limit = 20): Promise<MatterCandidate[]> {
  const rows = await db
    .select({ e: mcpEvents, connection: mcpConnections.name })
    .from(mcpEvents)
    .innerJoin(mcpConnections, eq(mcpEvents.connectionId, mcpConnections.id))
    .where(and(isNull(mcpEvents.processedAt), eq(mcpConnections.enabled, true)))
    .orderBy(asc(mcpEvents.id))
    .limit(limit);
  const out: MatterCandidate[] = [];
  for (const { e, connection } of rows) {
    const preview = eventPreview(e.data);
    out.push({
      key: `${APP_EVENT_MATTER_TYPE}:${e.connectionId}:${e.subscriptionId}:${e.eventId}`.slice(0, 400),
      type: APP_EVENT_MATTER_TYPE,
      impact: "low",
      evidence: { connection: e.connectionId, subscription: e.subscriptionId, event: e.eventId },
      summary: `${connection}: ${e.name}${preview ? ` · ${preview}` : ""}${e.occurredAt ? ` (${formatLocalShort(e.occurredAt, tz)})` : ""}`,
    });
    await db.update(mcpEvents).set({ processedAt: now }).where(eq(mcpEvents.id, e.id));
  }
  return out;
}

export async function pruneAppEvents(db: DB, now: Date): Promise<number> {
  const rows = await db
    .delete(mcpEvents)
    .where(lt(mcpEvents.receivedAt, new Date(now.getTime() - APP_EVENT_RETENTION_DAYS * 86_400_000)))
    .returning({ id: mcpEvents.id });
  return rows.length;
}
