/**
 * Connected apps: Steward as an MCP client of the user's other apps (Notion, Linear, GitHub, any
 * remote MCP server over Streamable HTTP, falling back to the legacy HTTP+SSE transport at the same
 * URL). Counterpart of mcp.ts, which serves Steward's own tools.
 *
 * Guardrails:
 *   - remote http(s) only; the URL must pass assertSafeUrl and resolve to public addresses, and the
 *     connection uses a fetch that re-checks every DNS answer at connect time. A connection the user
 *     explicitly marked "local network allowed" skips both (self-hosters run MCP servers on their LAN);
 *   - secrets (bearer token / header value) are AES-GCM encrypted with APP_SECRET and never returned;
 *   - discovery (`tools/list`) runs on demand (add, test, refresh) and in the daily job, never per chat
 *     request, so the chat's tool list stays byte-stable;
 *   - every call is re-checked here against the stored tool policy and how the agent cleared it
 *     (`AppCallGrant`: readOnlyHint, "allow", or the trust check's verdict; a change cleared by the
 *     trust check also needs allow_writes); "ask" tools and everything the trust check didn't clear
 *     run only from the `mcp_call` approval executor, while the tool is still offered and not "off";
 *   - results and errors have the connection's secret / OAuth tokens removed (plain, JSON-escaped and
 *     URL-encoded forms) before anything sees them; brain/src/tools-apps.ts wraps them with
 *     untrusted() and caps them.
 *
 * MCP Events (extension io.modelcontextprotocol/events, protocol 2026-07-28): the SDK installed here
 * (@modelcontextprotocol/sdk 1.32.x, protocol 2025-11-25) has no `server/discover` or `events/*`
 * support, so Steward can't subscribe yet. What's built: per-connection webhook secret, a signed
 * webhook receiver (Standard Webhooks profile, behind config apps.events), dedupe and the `app_event`
 * matter. See `eventsSupport`.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { AppCallGrant, AppsAccess, ConnectedAppInfo } from "@steward/brain";
import {
  type DB,
  type McpConnection,
  type McpToolInfo,
  AppConnectionError,
  NotFoundError,
  appToolName,
  exposedAppTools,
  getAppConnection,
  hintedRead,
  listAppConnections,
  recordAppDiscovery,
  toolPolicy,
} from "@steward/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Logger } from "pino";
import { decryptJson, encryptJson } from "./crypto.ts";
import { ConnectionOAuthProvider, OAUTH_CALLBACK_PATH, connectionIdOfState, encryptOAuthState, readOAuthState, staticClientState, stateMatches } from "./mcp-oauth.ts";
import { BlockedUrlError, assertSafeUrl, isPrivateAddress, publicOnlyFetch } from "./integrations/web.ts";

/** A problem the user can fix (bad URL, refused address, unknown tool): shown as a 400. */
export class AppsError extends Error {}

const DISCOVERY_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 60_000;
const MAX_TOOLS_PER_APP = 300;
/** Executor results are stored on the approval (2000 chars there). */
const MAX_EXECUTOR_RESULT = 1_500;

export const eventsSupport = {
  subscribe: false,
  reason:
    "App events need MCP protocol 2026-07-28 (Events extension). The MCP SDK Steward uses doesn't support subscribing yet, so this stays off until it does.",
} as const;

export interface AppsClientDeps {
  db: DB;
  /** APP_SECRET: encrypts connection secrets. */
  secret: string;
  /** Cap on app tools in chat when deferred tools are off (config apps.maxTools), read at use time. */
  maxTools: () => number;
  /** Webhook receiver switch (config apps.events), read at use time. */
  eventsEnabled?: () => boolean;
  /**
   * Steward's address without a request (publicUrl.forBackground). Sign-ins started from the dashboard
   * pass the address of that request instead; either way they come back to `<address>/connectors/mcp/callback`.
   */
  publicUrl?: string | (() => string);
  /** Tests: the HTTP layer (defaults to a public-only fetch, or plain fetch for local-network connections). */
  fetch?: FetchLike;
  /** Tests: DNS lookup. */
  resolve?: (host: string) => Promise<string[]>;
  now?: () => Date;
  log?: Pick<Logger, "warn" | "info">;
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address);

/** http(s), no credentials; unless local network is allowed: standard port, public host, public DNS. */
export async function assertAppUrl(raw: string, allowLocalNetwork: boolean, resolve: (host: string) => Promise<string[]> = defaultResolve): Promise<URL> {
  if (allowLocalNetwork) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new AppsError("That isn't a valid URL.");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new AppsError("Only http(s) MCP servers are supported.");
    if (u.username || u.password) throw new AppsError("Put credentials in the auth settings, not in the URL.");
    return u;
  }
  let u: URL;
  try {
    u = assertSafeUrl(raw);
  } catch (err) {
    throw new AppsError(`Can't connect to that address: ${err instanceof BlockedUrlError ? err.message : "not a valid URL"}. If the server is on your own network, tick "local network allowed".`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!isIP(host)) {
    let addrs: string[];
    try {
      addrs = await resolve(host);
    } catch {
      throw new AppsError(`Can't connect: ${host} doesn't resolve.`);
    }
    if (!addrs.length || addrs.some(isPrivateAddress)) {
      throw new AppsError(`Can't connect: ${host} points to a private network address. If the server is on your own network, tick "local network allowed".`);
    }
  }
  return u;
}

export const newWebhookSecret = () => `whsec_${randomBytes(32).toString("base64")}`;

/**
 * Standard Webhooks signature check (the MCP Events webhook profile): HMAC-SHA256 over
 * `${id}.${timestamp}.${body}` with the base64-decoded bytes after `whsec_`; the header may list
 * several space-separated `v1,<base64>` signatures (rotation). Timestamps older/newer than 5 min fail.
 */
export function verifyWebhook(secret: string, h: { id?: string; timestamp?: string; signature?: string }, body: string, nowMs: number): boolean {
  if (!h.id || !h.timestamp || !h.signature || !secret.startsWith("whsec_")) return false;
  const ts = Number(h.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > 300) return false;
  const expected = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${h.id}.${h.timestamp}.${body}`).digest();
  return h.signature.split(" ").some((part) => {
    const [v, sig] = part.split(",");
    if (v !== "v1" || !sig) return false;
    const got = Buffer.from(sig, "base64");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

type CallResult = {
  content?: Array<{ type: string; text?: string; uri?: string; name?: string; resource?: { uri: string; text?: string } }>;
  structuredContent?: unknown;
  isError?: boolean;
  toolResult?: unknown;
};

/** An MCP tool result as plain text (images/audio are left out; this is a text chat). */
export function resultText(r: CallResult): string {
  const parts: string[] = [];
  for (const c of r.content ?? []) {
    if (c.type === "text" && c.text !== undefined) parts.push(c.text);
    else if (c.type === "resource" && c.resource) parts.push(c.resource.text ?? `[file ${c.resource.uri}]`);
    else if (c.type === "resource_link") parts.push(`[link ${c.name ?? ""} ${c.uri ?? ""}]`.replace(/\s+\]/, "]"));
    else parts.push(`[${c.type} omitted]`);
  }
  if (!parts.length && r.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent));
  if (!parts.length && r.toolResult !== undefined) parts.push(JSON.stringify(r.toolResult));
  return parts.join("\n").trim();
}

/**
 * Decide whether a failed Streamable HTTP connect should be retried with the legacy HTTP+SSE
 * transport: a client error (4xx) other than 401/403 (an SSE-only server answers the POST with
 * 404/405/400). Auth problems, network errors and blocked addresses never fall back.
 */
export function shouldFallbackToSse(err: unknown): boolean {
  if (err instanceof UnauthorizedError) return false;
  if (!(err instanceof StreamableHTTPError)) return false;
  const code = err.code;
  return typeof code === "number" && code >= 400 && code < 500 && code !== 401 && code !== 403;
}

/** Shorter secrets aren't redacted (they'd match ordinary text). */
const MIN_REDACT_LEN = 6;

/** Remove each secret from `text` in its plain, JSON-escaped and URL-encoded forms. */
export function redactSecrets(text: string, secrets: ReadonlyArray<string | null | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (!s || s.length < MIN_REDACT_LEN) continue;
    const forms = [...new Set([s, JSON.stringify(s).slice(1, -1), encodeURIComponent(s), encodeURIComponent(s).replace(/%20/g, "+")])].sort((a, b) => b.length - a.length);
    for (const f of forms) out = out.split(f).join("[redacted]");
  }
  return out;
}

/** Where a tool is reachable from the chat: as its own tool, only via app_tools_search/app_call, or not at all. */
export type ToolReach = "direct" | "search" | "off";

/**
 * What the dashboard sees for one connection. Never the secret. `direct` = agent names loaded as
 * their own tools in chat (after the cap); without it, any tool with a small enough schema counts.
 */
export function connectionView(c: McpConnection, publicUrl?: string, direct?: ReadonlySet<string>) {
  const reachable = new Map(exposedAppTools([{ ...c, enabled: true }]).map((t) => [t.tool, t]));
  const tools = [...c.toolsCache]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => {
      const policy = toolPolicy(c, t.name);
      const def = reachable.get(t.name);
      const reach: ToolReach = policy === "off" || !def ? "off" : (direct ? direct.has(def.name) : def.direct) ? "direct" : "search";
      return {
        name: t.name,
        agentName: appToolName(c.slug, t.name),
        title: t.title ?? null,
        description: (t.description ?? "").slice(0, 300),
        policy,
        hint: t.annotations?.destructiveHint ? ("destructive" as const) : t.annotations?.readOnlyHint ? ("read_only" as const) : ("none" as const),
        reach,
      };
    });
  return {
    id: c.id,
    name: c.name,
    slug: c.slug,
    url: c.url,
    authKind: c.authKind,
    authHeader: c.authHeader,
    hasSecret: Boolean(c.secretEnc),
    oauth:
      c.authKind === "oauth"
        ? { signedIn: Boolean(c.oauthSignedInAt), signedInAt: c.oauthSignedInAt, clientId: c.oauthClientId, scope: c.oauthScope }
        : null,
    enabled: c.enabled,
    allowWrites: c.allowWrites,
    allowLocalNetwork: c.allowLocalNetwork,
    status: c.lastStatus,
    lastError: c.lastError,
    toolsRefreshedAt: c.toolsRefreshedAt,
    server: c.serverInfo ? { name: c.serverInfo.name ?? null, version: c.serverInfo.version ?? null } : null,
    tools,
    counts: {
      total: tools.length,
      direct: tools.filter((t) => t.reach === "direct").length,
      search: tools.filter((t) => t.reach === "search").length,
      off: tools.filter((t) => t.reach === "off").length,
    },
    events: {
      supported: eventsSupport.subscribe,
      reason: eventsSupport.reason,
      subscriptions: c.eventSubscriptions.map((s) => s.name),
      webhookUrl: publicUrl ? `${publicUrl.replace(/\/$/, "")}/mcp-events/${c.id}` : null,
    },
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}
export type ConnectionView = ReturnType<typeof connectionView>;

/** OAuth failures in words the user can act on. */
export function oauthFriendly(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/dynamic client registration|registration_endpoint|does not support.*registration/i.test(msg)) {
    return "This app doesn't register new clients automatically. Create an OAuth app in its developer settings, then enter its client ID (and secret) on this connection.";
  }
  if (/invalid_grant/i.test(msg)) return "The app refused the sign-in code (it may have expired). Try signing in again.";
  if (/invalid_client|unauthorized_client/i.test(msg)) return "The app refused Steward's client. Check the client ID and secret, or remove them to use automatic registration.";
  if (/redirect_uri/i.test(msg)) return `The app refused the return address. Allow ${OAUTH_CALLBACK_PATH} on the address you open Steward at in the app's OAuth settings.`;
  if (/metadata|well-known|404/i.test(msg)) return "Couldn't find this app's sign-in server. It may not support OAuth for MCP; try a token instead.";
  if (/EBLOCKED|private address/i.test(msg)) return "Blocked: the sign-in server resolves to a private network address.";
  return `Sign-in failed: ${msg.slice(0, 240)}`;
}

export function createAppsClient(deps: AppsClientDeps) {
  const now = deps.now ?? (() => new Date());
  const resolve = deps.resolve ?? defaultResolve;

  const secretOf = (c: McpConnection): string | null => (c.secretEnc ? decryptJson<{ secret: string }>(deps.secret, c.secretEnc).secret : null);

  function headersFor(c: McpConnection): Record<string, string> {
    const s = secretOf(c);
    if (c.authKind === "bearer" && s) return { authorization: `Bearer ${s}` };
    if (c.authKind === "header" && s && c.authHeader) return { [c.authHeader]: s };
    return {};
  }

  const fetchFor = (c: McpConnection): FetchLike | undefined => deps.fetch ?? (c.allowLocalNetwork ? undefined : publicOnlyFetch);
  const background = () => (typeof deps.publicUrl === "function" ? deps.publicUrl() : deps.publicUrl) ?? "http://localhost:8080";
  /** The OAuth redirect for `base` (the address of the request that starts the sign-in), else the background address. */
  const redirectUrl = (base?: string) => `${(base ?? background()).replace(/\/$/, "")}${OAUTH_CALLBACK_PATH}`;
  /** Provider for a connection: `redirect` for a new sign-in, else the redirect of its latest sign-in (the exchange must repeat it). */
  const oauthProvider = (c: McpConnection, redirect?: string) => {
    let last: string | undefined;
    try {
      last = readOAuthState(deps.secret, c).redirect;
    } catch {
      /* undecryptable state: start fresh */
    }
    return new ConnectionOAuthProvider(deps.db, deps.secret, c, redirect ?? last ?? redirectUrl(), now);
  };
  const signInAgain = (c: McpConnection) => new AppsError(`Sign in to ${c.name} again: Connectors → Connected apps → Sign in.`);

  /** Connections that only answered the legacy HTTP+SSE transport last time (tried first next time). */
  const legacySse = new Set<string>();

  type Transport = StreamableHTTPClientTransport | SSEClientTransport;

  /**
   * Streamable HTTP first; on a client error other than 401/403, the legacy HTTP+SSE transport at
   * the same URL with the same auth (headers or the OAuth provider) and the same fetch. If both
   * fail, Streamable HTTP's error is the one reported.
   */
  async function connect(c: McpConnection, url: URL, timeout: number, provider?: ConnectionOAuthProvider): Promise<{ client: Client; transport: Transport }> {
    const authOpts = c.authKind === "oauth" ? { authProvider: provider ?? oauthProvider(c) } : { requestInit: { headers: headersFor(c) } };
    const attempt = async (kind: "http" | "sse") => {
      const transport: Transport = kind === "sse" ? new SSEClientTransport(url, { ...authOpts, fetch: fetchFor(c) }) : new StreamableHTTPClientTransport(url, { ...authOpts, fetch: fetchFor(c) });
      const client = new Client({ name: "steward", version: "1.0.0" });
      try {
        await client.connect(transport, { timeout });
        return { client, transport };
      } catch (err) {
        await client.close().catch(() => {});
        throw err;
      }
    };
    if (legacySse.has(c.id)) {
      try {
        return await attempt("sse");
      } catch {
        legacySse.delete(c.id);
      }
    }
    try {
      return await attempt("http");
    } catch (err) {
      if (!shouldFallbackToSse(err)) throw err;
      try {
        const r = await attempt("sse");
        legacySse.add(c.id);
        deps.log?.info({ app: c.name }, "connected app uses the legacy HTTP+SSE transport");
        return r;
      } catch {
        throw err;
      }
    }
  }

  /** Connect, run `fn`, always close. The URL is re-checked at use time (DNS can change). */
  async function withClient<T>(c: McpConnection, fn: (client: Client) => Promise<T>, timeout: number, provider?: ConnectionOAuthProvider): Promise<T> {
    const url = await assertAppUrl(c.url, c.allowLocalNetwork, resolve);
    if (c.authKind === "oauth" && !c.oauthSignedInAt) throw signInAgain(c);
    // OAuth: the SDK attaches the token and refreshes it on a 401 through the provider.
    let conn: { client: Client; transport: Transport };
    try {
      conn = await connect(c, url, timeout, provider);
    } catch (err) {
      if (err instanceof UnauthorizedError && c.authKind === "oauth") throw signInAgain(c);
      throw err;
    }
    const { client, transport } = conn;
    try {
      return await fn(client);
    } catch (err) {
      if (err instanceof UnauthorizedError && c.authKind === "oauth") throw signInAgain(c);
      throw err;
    } finally {
      // End a stateful server's session (DELETE) instead of leaving it to time out.
      if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    }
  }

  /** Everything secret about a connection that an app could echo back: the token / header value, OAuth tokens. */
  const secretsOf = (c: McpConnection, provider?: ConnectionOAuthProvider): string[] => {
    const out: string[] = [];
    try {
      const s = secretOf(c);
      if (s) out.push(s);
    } catch {
      /* undecryptable: nothing to redact */
    }
    const t = provider?.tokens();
    if (t?.access_token) out.push(t.access_token);
    if (t?.refresh_token) out.push(t.refresh_token);
    return out;
  };

  /** Redact an error in place (message and stack) so it can be rethrown. */
  const redactError = (err: unknown, secrets: string[]): unknown => {
    if (err instanceof Error) {
      err.message = redactSecrets(err.message, secrets);
      if (err.stack) err.stack = redactSecrets(err.stack, secrets);
      return err;
    }
    return new Error(redactSecrets(String(err), secrets));
  };

  const friendly = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (/\b401\b|unauthori[sz]ed/i.test(msg)) return "The server refused the credentials (401). Check the token or header.";
    if (/\b403\b|forbidden/i.test(msg)) return "The server refused access (403). The token may lack permissions.";
    if (/EBLOCKED|private address/i.test(msg)) return "Blocked: the server resolves to a private network address.";
    return msg.slice(0, 300);
  };

  async function discover(id: string): Promise<McpConnection> {
    const c = await getAppConnection(deps.db, id);
    const provider = c.authKind === "oauth" ? oauthProvider(c) : undefined;
    try {
      const { tools, serverInfo } = await withClient(
        c,
        async (client) => {
          const out: McpToolInfo[] = [];
          let cursor: string | undefined;
          for (let page = 0; page < 10 && out.length < MAX_TOOLS_PER_APP; page++) {
            const r = await client.listTools(cursor ? { cursor } : undefined, { timeout: DISCOVERY_TIMEOUT_MS });
            for (const t of r.tools) {
              out.push({
                name: t.name,
                ...(t.title && { title: t.title }),
                ...(t.description && { description: t.description }),
                inputSchema: t.inputSchema as Record<string, unknown>,
                ...(t.annotations && {
                  annotations: {
                    ...(t.annotations.readOnlyHint !== undefined && { readOnlyHint: t.annotations.readOnlyHint }),
                    ...(t.annotations.destructiveHint !== undefined && { destructiveHint: t.annotations.destructiveHint }),
                    ...(t.annotations.idempotentHint !== undefined && { idempotentHint: t.annotations.idempotentHint }),
                    ...(t.annotations.openWorldHint !== undefined && { openWorldHint: t.annotations.openWorldHint }),
                  },
                }),
              });
            }
            cursor = r.nextCursor;
            if (!cursor) break;
          }
          const v = client.getServerVersion();
          const instructions = client.getInstructions();
          return {
            tools: out.slice(0, MAX_TOOLS_PER_APP),
            serverInfo: { ...(v?.name && { name: v.name }), ...(v?.version && { version: v.version }), ...(instructions && { instructions: instructions.slice(0, 2000) }) },
          };
        },
        DISCOVERY_TIMEOUT_MS,
        provider,
      );
      return recordAppDiscovery(deps.db, c.id, { ok: true, tools, serverInfo }, now());
    } catch (err) {
      const msg = err instanceof AppsError ? err.message : friendly(err);
      return recordAppDiscovery(deps.db, c.id, { ok: false, error: redactSecrets(msg, secretsOf(c, provider)) }, now());
    }
  }

  /** One tool call. The result text and any error have the connection's secrets removed. */
  async function call(c: McpConnection, tool: string, args: Record<string, unknown>): Promise<string> {
    const provider = c.authKind === "oauth" ? oauthProvider(c) : undefined;
    let r: CallResult;
    try {
      r = (await withClient(c, (client) => client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS }), CALL_TIMEOUT_MS, provider)) as CallResult;
    } catch (err) {
      throw redactError(err, secretsOf(c, provider));
    }
    const text = redactSecrets(resultText(r), secretsOf(c, provider));
    if (r.isError) throw new AppsError(`${c.name} returned an error: ${text.slice(0, 500) || "(no details)"}`);
    return text;
  }

  const findTool = (c: McpConnection, tool: string) => c.toolsCache.find((t) => t.name === tool);

  /**
   * Run a tool for the agent, re-checked against the stored policy: enabled, offered, not "off",
   * not "ask", and cleared the way the agent says (`grant`). Everything else needs an approval.
   */
  async function callTool(connectionId: string, tool: string, args: Record<string, unknown>, grant: AppCallGrant): Promise<string> {
    const c = await getAppConnection(deps.db, connectionId);
    const t = findTool(c, tool);
    const policy = t ? toolPolicy(c, tool) : "off";
    if (!c.enabled || !t || policy === "off") throw new AppsError(`${tool} isn't available in ${c.name} any more.`);
    if (policy === "ask") throw new AppsError(`${tool} in ${c.name} is set to ask first; it needs the user's approval.`);
    const cleared =
      policy === "allow" ||
      (grant.via === "hint" && hintedRead(t)) ||
      (grant.via === "trusted" && (grant.kind !== "change" || c.allowWrites));
    if (!cleared) throw new AppsError(`${tool} in ${c.name} needs the user's approval.`);
    return call(c, tool, args);
  }

  /** The `mcp_call` approval executor: runs exactly the approved tool + arguments, if still offered. */
  async function runApproved(payload: Record<string, unknown>): Promise<string> {
    const connectionId = String(payload.connectionId ?? "");
    const tool = String(payload.tool ?? "");
    const args = (payload.arguments && typeof payload.arguments === "object" ? payload.arguments : {}) as Record<string, unknown>;
    let c: McpConnection;
    try {
      c = await getAppConnection(deps.db, connectionId);
    } catch (err) {
      if (err instanceof AppConnectionError || err instanceof NotFoundError) throw new AppsError("That connected app was removed.");
      throw err;
    }
    if (!c.enabled) throw new AppsError(`${c.name} is switched off.`);
    const t = findTool(c, tool);
    if (!t || toolPolicy(c, tool) === "off") throw new AppsError(`${tool} isn't available in ${c.name} any more (switched off or no longer offered).`);
    // The user's own approval is the consent here: "Run changes I ask for without asking" isn't needed.
    const text = await call(c, tool, args);
    const out = `Ran ${tool} in ${c.name}.${text ? `\n${text}` : ""}`;
    return out.length > MAX_EXECUTOR_RESULT ? `${out.slice(0, MAX_EXECUTOR_RESULT)}…` : out;
  }

  async function connections(): Promise<ConnectedAppInfo[]> {
    return (await listAppConnections(deps.db)).map((c) => {
      const policies = { auto: 0, allow: 0, ask: 0, off: 0 };
      for (const t of c.toolsCache) policies[toolPolicy(c, t.name)]++;
      return { name: c.name, slug: c.slug, enabled: c.enabled, status: c.lastStatus, allowWrites: c.allowWrites, tools: c.toolsCache.length, policies, lastError: c.lastError };
    });
  }

  /**
   * Start an OAuth sign-in: discovery, client registration if needed, PKCE. Returns the app's sign-in
   * URL for the browser, or `null` when stored tokens already work (then the tools are refreshed).
   * `redirect`: the callback on the address the owner is using (oauthRedirectUrl(publicUrl.forRequest(c))).
   */
  async function startSignIn(id: string, redirect: string = redirectUrl()): Promise<{ url: string | null; connection: McpConnection }> {
    const c = await getAppConnection(deps.db, id);
    if (c.authKind !== "oauth") throw new AppsError(`${c.name} doesn't use OAuth sign-in.`);
    const url = await assertAppUrl(c.url, c.allowLocalNetwork, resolve);
    const provider = oauthProvider(c, redirect);
    await provider.forgetClientForOtherRedirect();
    let result: Awaited<ReturnType<typeof auth>>;
    try {
      result = await auth(provider, { serverUrl: url, ...(c.oauthScope && { scope: c.oauthScope }), fetchFn: fetchFor(c) });
    } catch (err) {
      throw new AppsError(oauthFriendly(err));
    }
    if (result === "AUTHORIZED") return { url: null, connection: await discover(c.id) };
    if (!provider.authorizationUrl) throw new AppsError(`${c.name} didn't return a sign-in page.`);
    return { url: provider.authorizationUrl.toString(), connection: c };
  }

  /** The browser came back from the app's sign-in page: check `state`, exchange the code, discover tools. */
  async function finishSignIn(state: string, code: string): Promise<McpConnection> {
    const id = connectionIdOfState(state);
    if (!id) throw new AppsError("That sign-in link isn't valid. Start the sign-in again from Connectors.");
    const c = await getAppConnection(deps.db, id).catch(() => null);
    if (!c || c.authKind !== "oauth") throw new AppsError("That sign-in link isn't valid. Start the sign-in again from Connectors.");
    if (!stateMatches(readOAuthState(deps.secret, c), state, now().getTime())) {
      throw new AppsError("That sign-in expired or was already used. Start it again from Connectors.");
    }
    const url = await assertAppUrl(c.url, c.allowLocalNetwork, resolve);
    const provider = oauthProvider(c);
    try {
      const r = await auth(provider, { serverUrl: url, authorizationCode: code, ...(c.oauthScope && { scope: c.oauthScope }), fetchFn: fetchFor(c) });
      if (r !== "AUTHORIZED") throw new Error("the app didn't accept the sign-in");
    } catch (err) {
      await provider.clearPending();
      throw new AppsError(oauthFriendly(err));
    }
    await provider.clearPending();
    return discover(c.id);
  }

  async function signOut(id: string): Promise<McpConnection> {
    const c = await getAppConnection(deps.db, id);
    if (c.authKind === "oauth") await oauthProvider(c).signOut();
    return getAppConnection(deps.db, id);
  }

  const access: AppsAccess = {
    tools: async () => exposedAppTools(await listAppConnections(deps.db)),
    maxTools: () => deps.maxTools(),
    callTool,
    connections,
  };

  return {
    access,
    discover,
    callTool,
    runApproved,
    connections,
    startSignIn,
    finishSignIn,
    signOut,
    oauthRedirectUrl: redirectUrl,
    /** Encrypted provider state for a client the user registered by hand. */
    staticClientEnc: (clientId: string, clientSecret?: string | null) => encryptOAuthState(deps.secret, staticClientState(clientId, clientSecret)),
    encryptSecret: (secret: string) => encryptJson(deps.secret, { secret }),
    webhookSecret: (c: McpConnection) => (c.webhookSecretEnc ? decryptJson<{ secret: string }>(deps.secret, c.webhookSecretEnc).secret : null),
    newWebhookSecretEnc: () => encryptJson(deps.secret, { secret: newWebhookSecret() }),
    validateUrl: (url: string, allowLocalNetwork: boolean) => assertAppUrl(url, allowLocalNetwork, resolve),
    eventsEnabled: () => deps.eventsEnabled?.() ?? false,
    /** Daily job: refresh every enabled connection's tool list. */
    async refreshAll(): Promise<{ ok: number; failed: number }> {
      let ok = 0;
      let failed = 0;
      for (const c of await listAppConnections(deps.db)) {
        if (!c.enabled) continue;
        const r = await discover(c.id);
        if (r.lastStatus === "ok") ok++;
        else {
          failed++;
          deps.log?.warn({ app: c.name, err: r.lastError }, "connected app refresh failed");
        }
      }
      return { ok, failed };
    },
  };
}
export type AppsClient = ReturnType<typeof createAppsClient>;
