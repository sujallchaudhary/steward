/**
 * HTTP side of connected apps (mcp-client.ts):
 *   /api/mcp-connections            (session-authenticated; mounted under /api by http.ts)
 *     GET    /                      list + settings
 *     POST   /                      add (then a first discovery)
 *     PUT    /settings              { maxTools }
 *     POST   /refresh               refresh every enabled connection
 *     PATCH  /:id                   name, url, auth, switches, tool policies ({ toolPolicies: { tool: auto|allow|ask|off } })
 *     DELETE /:id
 *     POST   /:id/test | /:id/refresh   connect and list tools now
 *     POST   /:id/oauth/start       OAuth: returns the app's sign-in URL ({ url }) or { connected: true }
 *     POST   /:id/oauth/sign-out    OAuth: forget the tokens (the client registration is kept)
 *   /connectors/mcp/callback        OAuth redirect target (browser, session cookie; mounted in http.ts)
 *   /mcp-events/:connectionId       MCP Events webhook receiver (signed; config apps.events)
 * Secrets are accepted, encrypted, and never returned (views carry `hasSecret` only).
 */
import { MAX_DEFERRED_APP_TOOLS, directAppTools } from "@steward/brain";
import {
  type DB,
  MCP_AUTH_KINDS,
  type McpConnection,
  TOOL_POLICIES,
  applyToolPolicies,
  createAppConnection,
  exposedAppTools,
  getAppConnection,
  listAppConnections,
  recordAppEvent,
  removeAppConnection,
  updateAppConnection,
} from "@steward/core";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { RuntimeConfig } from "./config.ts";
import { type AppsClient, AppsError, connectionView, eventsSupport, verifyWebhook } from "./mcp-client.ts";

export interface AppsHttpDeps {
  db: DB;
  apps: AppsClient;
  config?: RuntimeConfig;
  /** Steward's address for this request (publicUrl.forRequest): webhook URLs and OAuth redirects. */
  publicUrl: (c: Context) => string;
  now: () => Date;
  onChange?: () => void;
}

const headerName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{1,64}$/, "a plain HTTP header name like X-API-Key")
  .refine((h) => !/^(host|content-length|content-type|connection|transfer-encoding|cookie|mcp-session-id|mcp-protocol-version)$/i.test(h), "that header is managed by the connection itself");
const toolNames = z.array(z.string().min(1).max(200)).max(500);

const createBody = z.object({
  name: z.string().trim().min(1).max(60),
  url: z.string().trim().min(8).max(500),
  authKind: z.enum(MCP_AUTH_KINDS).default("none"),
  authHeader: headerName.optional().nullable(),
  secret: z.string().trim().min(1).max(4000).optional().nullable(),
  allowWrites: z.boolean().optional(),
  allowLocalNetwork: z.boolean().optional(),
  /** OAuth: a client the user registered by hand (apps without dynamic registration), and scopes to ask for. */
  oauthClientId: z.string().trim().max(300).optional().nullable(),
  oauthClientSecret: z.string().trim().max(2000).optional().nullable(),
  oauthScope: z.string().trim().max(500).optional().nullable(),
});

const patchBody = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  url: z.string().trim().min(8).max(500).optional(),
  authKind: z.enum(MCP_AUTH_KINDS).optional(),
  authHeader: headerName.optional().nullable(),
  /** "" or null clears the secret; omitted keeps it. */
  secret: z.string().trim().max(4000).optional().nullable(),
  enabled: z.boolean().optional(),
  allowWrites: z.boolean().optional(),
  allowLocalNetwork: z.boolean().optional(),
  /** Per-tool policy changes; tools not named keep theirs. */
  toolPolicies: z.record(z.string().min(1).max(200), z.enum(TOOL_POLICIES)).optional(),
  /** Older dashboards: the raw lists (off / always allow / ask first). */
  disabledTools: toolNames.optional(),
  readTools: toolNames.optional(),
  askTools: toolNames.optional(),
  /** OAuth: "" or null removes the hand-registered client (back to automatic registration). Changing it signs out. */
  oauthClientId: z.string().trim().max(300).optional().nullable(),
  oauthClientSecret: z.string().trim().max(2000).optional().nullable(),
  oauthScope: z.string().trim().max(500).optional().nullable(),
});

class BadRequest extends Error {}

async function parse<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
  const r = schema.safeParse(await c.req.json().catch(() => ({})));
  if (!r.success) throw new BadRequest(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
}

export function appsApi(deps: AppsHttpDeps) {
  const app = new Hono();
  const changed = <T>(v: T) => (deps.onChange?.(), v);

  /** Agent names loaded as their own tools in chat right now (the rest are reachable via app_call). */
  const directNames = (rows: McpConnection[]) => {
    const deferred = deps.config?.get("chat").deferTools === "on";
    const cap = deferred ? MAX_DEFERRED_APP_TOOLS : (deps.config?.get("apps").maxTools ?? 30);
    return new Set(directAppTools(exposedAppTools(rows), cap).map((d) => d.name));
  };
  const reach = (rows: McpConnection[]) => {
    const reachable = exposedAppTools(rows).length;
    const direct = directNames(rows).size;
    return { reachable, direct, viaSearch: reachable - direct };
  };
  const view = async (c: McpConnection, ctx: Context) => connectionView(c, deps.publicUrl(ctx), directNames(await listAppConnections(deps.db)));

  app.onError((err, c) => {
    if (err instanceof BadRequest || err instanceof AppsError) return c.json({ error: err.message }, 400);
    if (err.name === "NotFoundError" || err.name === "AppConnectionError") return c.json({ error: "No such connected app." }, 404);
    return c.json({ error: err.message || "internal error" }, 500);
  });

  const settings = () => {
    const a = deps.config?.get("apps");
    return {
      maxTools: a?.maxTools ?? 30,
      maxToolsLocked: deps.config?.isEnvLocked("apps", "maxTools") ?? false,
      deferredTools: deps.config?.get("chat").deferTools === "on",
      eventsReceiver: a?.events === "on",
      events: eventsSupport,
    };
  };

  app.get("/", async (c) => {
    const rows = await listAppConnections(deps.db);
    const direct = directNames(rows);
    const r = reach(rows);
    return c.json({ connections: rows.map((row) => connectionView(row, deps.publicUrl(c), direct)), settings: settings(), exposedTools: r.reachable, reach: r });
  });

  app.put("/settings", async (c) => {
    if (!deps.config) throw new BadRequest("Settings aren't available on this server.");
    const b = await parse(c, z.object({ maxTools: z.number().int().min(0).max(100) }));
    try {
      await deps.config.update("apps", { maxTools: b.maxTools });
    } catch (err) {
      throw new BadRequest(err instanceof Error ? err.message : String(err));
    }
    return c.json(changed(settings()));
  });

  app.post("/refresh", async (c) => c.json(changed(await deps.apps.refreshAll())));

  app.post("/", async (c) => {
    const b = await parse(c, createBody);
    if ((b.authKind === "bearer" || b.authKind === "header") && !b.secret) throw new BadRequest(b.authKind === "bearer" ? "Enter the token." : "Enter the header value.");
    if (b.oauthClientSecret && !b.oauthClientId) throw new BadRequest("Enter the client ID that goes with the client secret.");
    if (b.authKind === "header" && !b.authHeader) throw new BadRequest("Enter the header name.");
    await deps.apps.validateUrl(b.url, b.allowLocalNetwork ?? false);
    const row = await createAppConnection(
      deps.db,
      {
        name: b.name,
        url: b.url,
        authKind: b.authKind,
        authHeader: b.authHeader ?? null,
        secretEnc: b.secret && (b.authKind === "bearer" || b.authKind === "header") ? deps.apps.encryptSecret(b.secret) : null,
        allowWrites: b.allowWrites,
        allowLocalNetwork: b.allowLocalNetwork,
        webhookSecretEnc: deps.apps.newWebhookSecretEnc(),
        ...(b.authKind === "oauth" && {
          oauthEnc: b.oauthClientId ? deps.apps.staticClientEnc(b.oauthClientId, b.oauthClientSecret) : null,
          oauthClientId: b.oauthClientId || null,
          oauthScope: b.oauthScope || null,
        }),
      },
      deps.now(),
    );
    // OAuth apps need a sign-in before anything can be listed: the dashboard starts it next.
    if (row.authKind === "oauth") return c.json(changed(await view(row, c)), 201);
    // First discovery right away; a failure is stored on the row, not an error for the request.
    return c.json(changed(await view(await deps.apps.discover(row.id), c)), 201);
  });

  app.patch("/:id", async (c) => {
    const cur = await getAppConnection(deps.db, c.req.param("id"));
    const b = await parse(c, patchBody);
    const authKind = b.authKind ?? cur.authKind;
    const url = b.url ?? cur.url;
    const local = b.allowLocalNetwork ?? cur.allowLocalNetwork;
    if (b.url !== undefined || b.allowLocalNetwork === false) await deps.apps.validateUrl(url, local);
    const patch: Parameters<typeof updateAppConnection>[2] = {
      ...(b.name !== undefined && { name: b.name }),
      ...(b.url !== undefined && { url: b.url }),
      ...(b.authKind !== undefined && { authKind: b.authKind }),
      ...(b.authHeader !== undefined && { authHeader: b.authHeader }),
      ...(b.enabled !== undefined && { enabled: b.enabled }),
      ...(b.allowWrites !== undefined && { allowWrites: b.allowWrites }),
      ...(b.allowLocalNetwork !== undefined && { allowLocalNetwork: b.allowLocalNetwork }),
      ...(b.disabledTools !== undefined && { disabledTools: [...new Set(b.disabledTools)].sort() }),
      ...(b.readTools !== undefined && { readTools: [...new Set(b.readTools)].sort() }),
      ...(b.askTools !== undefined && { askTools: [...new Set(b.askTools)].sort() }),
    };
    if (b.toolPolicies) {
      const base = { disabledTools: patch.disabledTools ?? cur.disabledTools, askTools: patch.askTools ?? cur.askTools, readTools: patch.readTools ?? cur.readTools };
      Object.assign(patch, applyToolPolicies(base, b.toolPolicies));
    }
    if (b.secret !== undefined) patch.secretEnc = b.secret ? deps.apps.encryptSecret(b.secret) : null;
    if (authKind === "none" || authKind === "oauth") patch.secretEnc = null;
    const secretAfter = patch.secretEnc !== undefined ? patch.secretEnc : cur.secretEnc;
    if ((authKind === "bearer" || authKind === "header") && !secretAfter) throw new BadRequest(authKind === "bearer" ? "Enter the token." : "Enter the header value.");
    if (authKind !== "oauth") {
      if (cur.authKind === "oauth") Object.assign(patch, { oauthEnc: null, oauthClientId: null, oauthScope: null, oauthSignedInAt: null });
    } else {
      // A new client, a new scope, a new server or switching to OAuth: the old sign-in no longer applies.
      const clientChanged = b.oauthClientId !== undefined && (b.oauthClientId || null) !== (cur.oauthClientId || null);
      const secretChanged = b.oauthClientSecret !== undefined;
      const scopeChanged = b.oauthScope !== undefined && (b.oauthScope || null) !== cur.oauthScope;
      if (cur.authKind !== "oauth" || clientChanged || secretChanged || scopeChanged || b.url !== undefined) {
        const clientId = b.oauthClientId !== undefined ? b.oauthClientId || null : cur.authKind === "oauth" ? cur.oauthClientId : null;
        if (b.oauthClientSecret && !clientId) throw new BadRequest("Enter the client ID that goes with the client secret.");
        // Keep a hand-registered client only if the user is (re)entering it; a dynamic one is re-registered.
        const keepStatic = clientId && (clientChanged || secretChanged);
        Object.assign(patch, {
          oauthEnc: keepStatic ? deps.apps.staticClientEnc(clientId, b.oauthClientSecret) : null,
          oauthClientId: keepStatic ? clientId : null,
          oauthSignedInAt: null,
          ...(b.oauthScope !== undefined && { oauthScope: b.oauthScope || null }),
        });
      }
    }
    if (authKind === "header" && !(b.authHeader !== undefined ? b.authHeader : cur.authHeader)) throw new BadRequest("Enter the header name.");
    return c.json(changed(await view(await updateAppConnection(deps.db, cur.id, patch, deps.now()), c)));
  });

  app.delete("/:id", async (c) => {
    const cur = await getAppConnection(deps.db, c.req.param("id"));
    await removeAppConnection(deps.db, cur.id);
    return c.json(changed({ ok: true }));
  });

  const discover = async (c: Context) => {
    const cur = await getAppConnection(deps.db, c.req.param("id")!);
    return c.json(changed(await view(await deps.apps.discover(cur.id), c)));
  };
  app.post("/:id/test", discover);
  app.post("/:id/refresh", discover);

  app.post("/:id/oauth/start", async (c) => {
    const cur = await getAppConnection(deps.db, c.req.param("id"));
    const redirectUri = deps.apps.oauthRedirectUrl(deps.publicUrl(c));
    const r = await deps.apps.startSignIn(cur.id, redirectUri);
    return c.json(r.url ? { url: r.url, redirectUri } : changed({ connected: true, connection: await view(r.connection, c) }));
  });
  app.post("/:id/oauth/sign-out", async (c) => {
    const cur = await getAppConnection(deps.db, c.req.param("id"));
    return c.json(changed(await view(await deps.apps.signOut(cur.id), c)));
  });
  return app;
}

/** Signed MCP Events webhooks (see verifyWebhook). Off unless config apps.events is on. */
export function appEventsWebhook(deps: Pick<AppsHttpDeps, "db" | "apps" | "now" | "onChange">) {
  const app = new Hono();
  const MAX_BODY = 64 * 1024;
  app.post("/:connectionId", async (c) => {
    if (!deps.apps.eventsEnabled()) return c.json({ error: "not found" }, 404);
    const id = c.req.param("connectionId");
    if (!/^[0-9a-f-]{36}$/.test(id)) return c.json({ error: "not found" }, 404);
    const conn = await getAppConnection(deps.db, id).catch(() => null);
    const secret = conn ? deps.apps.webhookSecret(conn) : null;
    if (!conn || !conn.enabled || !secret) return c.json({ error: "not found" }, 404);
    if (Number(c.req.header("content-length") ?? 0) > MAX_BODY) return c.json({ error: "too large" }, 413);
    const raw = await c.req.text();
    if (raw.length > MAX_BODY) return c.json({ error: "too large" }, 413);
    const h = { id: c.req.header("webhook-id"), timestamp: c.req.header("webhook-timestamp"), signature: c.req.header("webhook-signature") };
    if (!verifyWebhook(secret, h, raw, deps.now().getTime())) return c.json({ error: "bad signature" }, 401);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    // Control messages carry `type` instead of `eventId`.
    if (body.type === "verification" && typeof body.challenge === "string") return c.json({ challenge: body.challenge });
    if (typeof body.type === "string") return c.json({ ok: true });
    const subscriptionId = c.req.header("x-mcp-subscription-id") ?? "";
    if (!conn.eventSubscriptions.some((s) => s.id && s.id === subscriptionId)) return c.json({ error: "unknown subscription" }, 410);
    if (typeof body.eventId !== "string" || typeof body.name !== "string") return c.json({ error: "missing eventId or name" }, 400);
    const at = typeof body.timestamp === "string" ? new Date(body.timestamp) : null;
    const fresh = await recordAppEvent(
      deps.db,
      { connectionId: conn.id, subscriptionId, eventId: body.eventId, name: body.name, data: body.data ?? null, occurredAt: at && !Number.isNaN(at.getTime()) ? at : null },
      deps.now(),
    );
    if (fresh) deps.onChange?.();
    return c.json({ ok: true, duplicate: !fresh });
  });
  return app;
}
