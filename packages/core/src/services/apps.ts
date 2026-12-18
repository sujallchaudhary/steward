/**
 * Connected apps: other apps' MCP servers that the chat agent may use (Steward as an MCP client).
 * Rows only; the network side (discovery, calls, encryption) lives in apps/server/src/mcp-client.ts.
 *
 * Exposure rules (code, never the model):
 *   - a tool is "read" when the server marks it readOnlyHint (and not destructiveHint), or the user
 *     allowlisted it as read; everything else is "write" and runs only after the user approves;
 *   - write tools are not exposed at all unless the connection has allow_writes on;
 *   - tools the user switched off, and disabled connections, are never exposed;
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
/** Tool input schemas larger than this (JSON chars) are skipped: they'd bloat every request. */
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

export function isReadTool(tool: Pick<McpToolInfo, "name" | "annotations">, readTools: readonly string[]): boolean {
  if (readTools.includes(tool.name)) return true;
  return tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true;
}

export interface AppToolDef {
  connectionId: string;
  connection: string;
  slug: string;
  /** The tool's name on the app's server. */
  tool: string;
  /** The agent-facing name, `mcp__<slug>__<tool>`. */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  access: "read" | "write";
}

/** Strip anything that would make Claude reject the schema; the root must be an object. */
function toolSchema(s: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!s || typeof s !== "object") return { type: "object", properties: {} };
  if (JSON.stringify(s).length > MAX_APP_TOOL_SCHEMA) return null;
  const { $schema: _drop, ...rest } = s;
  return { ...rest, type: "object" };
}

/** The tools a set of connections exposes to the agent, in a fixed order (see the header). */
export function exposedAppTools(rows: McpConnection[]): AppToolDef[] {
  const out: AppToolDef[] = [];
  for (const c of [...rows].sort((a, b) => a.slug.localeCompare(b.slug))) {
    if (!c.enabled) continue;
    const seen = new Set<string>();
    for (const t of [...c.toolsCache].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (c.disabledTools.includes(t.name)) continue;
      const access = isReadTool(t, c.readTools) ? "read" : "write";
      if (access === "write" && !c.allowWrites) continue;
      const schema = toolSchema(t.inputSchema);
      if (!schema) continue;
      const name = appToolName(c.slug, t.name);
      if (seen.has(name)) continue;
      seen.add(name);
      const desc = (t.description ?? t.title ?? t.name).replace(/\s+/g, " ").trim().slice(0, MAX_APP_TOOL_DESCRIPTION);
      out.push({
        connectionId: c.id,
        connection: c.name,
        slug: c.slug,
        tool: t.name,
        name,
        description: `[${c.name}] ${desc}${access === "write" ? " (Changes data in the app: runs only after the user approves.)" : ""}`,
        inputSchema: schema,
        access,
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
    | "name" | "url" | "authKind" | "authHeader" | "secretEnc" | "enabled" | "allowWrites" | "allowLocalNetwork" | "disabledTools" | "readTools" | "eventSubscriptions"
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
