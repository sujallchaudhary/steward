import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { type DB, getAppConnection, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { Hono } from "hono";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { RuntimeConfig } from "../src/config.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { type AppsClient, createAppsClient } from "../src/mcp-client.ts";
import { readOAuthState } from "../src/mcp-oauth.ts";

const SECRET = "s".repeat(40);
const PUBLIC = "https://steward.example.com";
let now = new Date("2026-12-19T05:00:00Z");

let db: DB;
let close: () => Promise<void>;
let apps: AppsClient;
let app: ReturnType<typeof createHttpApp>;
let cookie: string;

// ---------- A fake app: an MCP server at notes.example/mcp and its OAuth server at auth.example ----------
const MCP_URL = "https://notes.example/mcp";
const ISSUER = "https://auth.example";
const oauth = {
  registrations: 0,
  validTokens: new Set<string>(),
  refreshTokens: new Map<string, string>(), // refresh token → next access token
  refreshFails: false,
  challenge: "" as string,
  lastTokenRequest: null as URLSearchParams | null,
  issued: 0,
};
function issue(): { access_token: string; refresh_token: string; token_type: string; expires_in: number } {
  oauth.issued += 1;
  const access = `at-${oauth.issued}`;
  const refresh = `rt-${oauth.issued}`;
  oauth.validTokens.add(access);
  oauth.refreshTokens.set(refresh, access);
  return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 };
}

const notes = new Hono();
notes.get("/.well-known/oauth-protected-resource/mcp", (c) => c.json({ resource: MCP_URL, authorization_servers: [ISSUER] }));
notes.get("/.well-known/oauth-protected-resource", (c) => c.json({ resource: MCP_URL, authorization_servers: [ISSUER] }));
notes.all("/mcp", async (c) => {
  const token = (c.req.header("authorization") ?? "").replace(/^Bearer /, "");
  if (!oauth.validTokens.has(token)) {
    return c.json({ error: "invalid_token" }, 401, {
      "WWW-Authenticate": `Bearer resource_metadata="https://notes.example/.well-known/oauth-protected-resource/mcp"`,
    });
  }
  const server = new McpServer({ name: "fake-notes", version: "1.0.0" });
  server.registerTool("search_notes", { description: "Search notes.", inputSchema: { q: z.string() }, annotations: { readOnlyHint: true } }, async ({ q }) => ({
    content: [{ type: "text", text: `found ${q}` }],
  }));
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(c.req.raw);
});

const authServer = new Hono();
authServer.get("/.well-known/oauth-authorization-server", (c) =>
  c.json({
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    registration_endpoint: `${ISSUER}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
  }),
);
authServer.post("/register", async (c) => {
  oauth.registrations += 1;
  const body = (await c.req.json()) as Record<string, unknown>;
  return c.json({ ...body, client_id: `dyn-${oauth.registrations}`, client_id_issued_at: 1 }, 201);
});
authServer.post("/token", async (c) => {
  const form = new URLSearchParams(await c.req.text());
  oauth.lastTokenRequest = form;
  if (form.get("grant_type") === "authorization_code") {
    const verifier = form.get("code_verifier") ?? "";
    const s256 = createHash("sha256").update(verifier).digest("base64url");
    if (form.get("code") !== "good-code" || s256 !== oauth.challenge) return c.json({ error: "invalid_grant" }, 400);
    return c.json(issue());
  }
  if (form.get("grant_type") === "refresh_token") {
    if (oauth.refreshFails || !oauth.refreshTokens.has(form.get("refresh_token") ?? "")) return c.json({ error: "invalid_grant" }, 400);
    return c.json(issue());
  }
  return c.json({ error: "unsupported_grant_type" }, 400);
});

const fakeFetch = async (url: string | URL, init?: RequestInit): Promise<Response> => {
  const req = new Request(url, init);
  const host = new URL(req.url).host;
  if (host === "notes.example") return notes.fetch(req);
  if (host === "auth.example") return authServer.fetch(req);
  return new Response("not found", { status: 404 });
};
const resolve = async () => ["93.184.216.34"];

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  const store = new IntegrationStore(db, SECRET);
  const config = await RuntimeConfig.load(store, {});
  apps = createAppsClient({ db, secret: SECRET, maxTools: () => 30, fetch: fakeFetch, resolve, now: () => now, publicUrl: PUBLIC });
  app = createHttpApp({
    db,
    env: { APP_SECRET: SECRET, PUBLIC_URL: PUBLIC },
    config,
    store,
    google: { clientId: "cid", clientSecret: "gsecret", publicUrl: PUBLIC },
    log: pino({ level: "silent" }),
    apps,
    now: () => now,
  });
  const link = await createLoginLink(db, PUBLIC, now);
  cookie = ((await app.request(link.replace(PUBLIC, ""))).headers.get("set-cookie") ?? "").split(";")[0]!;
});
afterAll(() => close());
beforeEach(() => {
  oauth.refreshFails = false;
});

const call = async (method: string, path: string, body?: unknown) =>
  app.request(`/api/mcp-connections${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

type View = { id: string; status: string; lastError: string | null; authKind: string; oauth: { signedIn: boolean; clientId: string | null } | null; tools: Array<{ name: string }> };

async function signIn(id: string): Promise<{ start: URL; final: View; redirect: string }> {
  const r = await call("POST", `/${id}/oauth/start`);
  const body = (await r.json()) as { url: string; redirectUri: string };
  expect(r.status, JSON.stringify(body)).toBe(200);
  const start = new URL(body.url);
  oauth.challenge = start.searchParams.get("code_challenge") ?? "";
  // The user signs in at the app; the app sends the browser back with a code.
  const back = await app.request(`/connectors/mcp/callback?code=good-code&state=${encodeURIComponent(start.searchParams.get("state")!)}`, { headers: { cookie } });
  const final = (await (await call("GET", "")).json()) as { connections: View[] };
  return { start, final: final.connections.find((c) => c.id === id)!, redirect: back.headers.get("location") ?? "" };
}

describe("connected apps: OAuth sign-in", () => {
  let id = "";

  it("adds an OAuth app without contacting it, then signs in with discovery, dynamic registration and PKCE", async () => {
    const res = await call("POST", "", { name: "Notes", url: MCP_URL, authKind: "oauth" });
    const created = (await res.json()) as View;
    expect(res.status).toBe(201);
    expect(created).toMatchObject({ authKind: "oauth", status: "untested", oauth: { signedIn: false } });
    id = created.id;

    const { start, final, redirect } = await signIn(id);
    expect(`${start.origin}${start.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(start.searchParams.get("client_id")).toBe("dyn-1");
    expect(start.searchParams.get("redirect_uri")).toBe(`${PUBLIC}/connectors/mcp/callback`);
    expect(start.searchParams.get("code_challenge_method")).toBe("S256");
    expect(start.searchParams.get("state")).toMatch(new RegExp(`^${id}\\.`));
    expect(start.searchParams.get("resource")).toBe(MCP_URL);
    expect(oauth.registrations).toBe(1);

    expect(redirect).toBe("/connectors?app_connected=Notes");
    expect(final).toMatchObject({ status: "ok", oauth: { signedIn: true, clientId: "dyn-1" } });
    expect(final.tools.map((t) => t.name)).toEqual(["search_notes"]);
  });

  it("never returns tokens, the verifier or the client registration through the API", async () => {
    const all = await (await call("GET", "")).text();
    for (const s of ["at-1", "rt-1", "code_verifier", "access_token", "refresh_token"]) expect(all).not.toContain(s);
    const row = await getAppConnection(db, id);
    expect(row.oauthEnc).not.toContain("at-1"); // encrypted at rest
    expect(readOAuthState(SECRET, row).tokens?.access_token).toBe("at-1");
    expect(readOAuthState(SECRET, row).pending).toBeUndefined(); // state is single-use
  });

  it("reads through the app with the token, and refreshes it when the app rejects the old one", async () => {
    expect(await apps.callTool(id, "search_notes", { q: "roadmap" }, { via: "hint" })).toContain("found roadmap");
    oauth.validTokens.delete("at-1"); // expired / revoked at the app
    expect(await apps.callTool(id, "search_notes", { q: "again" }, { via: "hint" })).toContain("found again");
    expect(oauth.lastTokenRequest?.get("grant_type")).toBe("refresh_token");
    expect(readOAuthState(SECRET, await getAppConnection(db, id)).tokens?.access_token).toBe("at-2");
  });

  it("asks to sign in again when the refresh is refused", async () => {
    oauth.validTokens.clear();
    oauth.refreshFails = true;
    await expect(apps.callTool(id, "search_notes", { q: "x" }, { via: "hint" })).rejects.toThrow(/Sign in to Notes again/);
    const r = (await (await call("POST", `/${id}/test`)).json()) as View;
    expect(r.status).toBe("error");
    expect(r.lastError).toMatch(/Sign in to Notes again/);
  });

  it("refuses a callback with a wrong, reused or expired state", async () => {
    const r = await call("POST", `/${id}/oauth/start`);
    const start = new URL(((await r.json()) as { url: string }).url);
    oauth.challenge = start.searchParams.get("code_challenge") ?? "";
    const state = start.searchParams.get("state")!;

    const forged = await app.request(`/connectors/mcp/callback?code=good-code&state=${encodeURIComponent(`${id}.forged`)}`, { headers: { cookie } });
    expect(forged.headers.get("location")).toMatch(/app_error=.*expired/);

    const unauthenticated = await app.request(`/connectors/mcp/callback?code=good-code&state=${encodeURIComponent(state)}`);
    expect(unauthenticated.status).toBe(401);

    now = new Date(now.getTime() + 16 * 60_000);
    const late = await app.request(`/connectors/mcp/callback?code=good-code&state=${encodeURIComponent(state)}`, { headers: { cookie } });
    expect(late.headers.get("location")).toMatch(/app_error=.*expired/);
  });

  it("passes on the app's own error (the user cancelled)", async () => {
    const r = await app.request("/connectors/mcp/callback?error=access_denied&error_description=User%20cancelled", { headers: { cookie } });
    expect(r.headers.get("location")).toBe("/connectors?app_error=User%20cancelled");
  });

  it("signs out (tokens forgotten, registration kept) and signs back in without registering again", async () => {
    const out = (await (await call("POST", `/${id}/oauth/sign-out`)).json()) as View;
    expect(out.oauth).toMatchObject({ signedIn: false, clientId: "dyn-1" });
    await expect(apps.callTool(id, "search_notes", { q: "x" }, { via: "hint" })).rejects.toThrow(/Sign in to Notes again/);
    const { final } = await signIn(id);
    expect(final).toMatchObject({ status: "ok", oauth: { signedIn: true } });
    expect(oauth.registrations).toBe(1);
  });

  it("uses a hand-registered client (no dynamic registration) when one is entered", async () => {
    const res = await call("POST", "", { name: "Wiki", url: MCP_URL, authKind: "oauth", oauthClientId: "static-1", oauthClientSecret: "shh" });
    const created = (await res.json()) as View;
    expect(created.oauth).toMatchObject({ clientId: "static-1", signedIn: false });
    const { start, final } = await signIn(created.id);
    expect(start.searchParams.get("client_id")).toBe("static-1");
    expect(oauth.registrations).toBe(1); // unchanged
    expect(oauth.lastTokenRequest?.get("client_secret")).toBe("shh");
    expect(final.status).toBe("ok");
    expect(await (await call("GET", "")).text()).not.toContain("shh");
  });

  it("switching a token app to OAuth drops the token; changing the client signs out", async () => {
    const res = await call("POST", "", { name: "Board", url: MCP_URL, authKind: "bearer", secret: "tok-123" });
    const v = (await res.json()) as View;
    const patched = (await (await call("PATCH", `/${v.id}`, { authKind: "oauth" })).json()) as View & { hasSecret: boolean };
    expect(patched).toMatchObject({ authKind: "oauth", hasSecret: false, oauth: { signedIn: false } });
    await signIn(v.id);
    const changed = (await (await call("PATCH", `/${v.id}`, { oauthClientId: "other-client" })).json()) as View;
    expect(changed.oauth).toMatchObject({ signedIn: false, clientId: "other-client" });
  });
});

describe("connected apps: OAuth redirect follows the address the dashboard is open at", () => {
  const LOCAL = "http://localhost:8080";
  const DOMAIN = "https://steward.sujal.info";
  let detectApp: ReturnType<typeof createHttpApp>;
  let detectCookie: string;
  beforeAll(async () => {
    const store = new IntegrationStore(db, SECRET);
    // A local install (PUBLIC_URL left at localhost) behind the user's own nginx with a domain.
    const detectApps = createAppsClient({ db, secret: SECRET, maxTools: () => 30, fetch: fakeFetch, resolve, now: () => now, publicUrl: LOCAL });
    detectApp = createHttpApp({
      db,
      env: { APP_SECRET: SECRET, PUBLIC_URL: LOCAL },
      config: await RuntimeConfig.load(store, { PUBLIC_URL: LOCAL }),
      store,
      google: { publicUrl: LOCAL },
      log: pino({ level: "silent" }),
      apps: detectApps,
      now: () => now,
    });
    const link = await createLoginLink(db, LOCAL, now);
    detectCookie = ((await detectApp.request(link.replace(LOCAL, ""))).headers.get("set-cookie") ?? "").split(";")[0]!;
  });
  const req = (method: string, path: string, origin: string, body?: unknown) =>
    detectApp.request(path, {
      method,
      headers: { cookie: detectCookie, origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it("signs in with the domain's callback and repeats it in the token exchange; re-registers for another address", async () => {
    const created = (await (await req("POST", "/api/mcp-connections", DOMAIN, { name: "Docs", url: MCP_URL, authKind: "oauth" })).json()) as View & {
      events: { webhookUrl: string | null };
    };
    expect(created.events.webhookUrl).toBe(`${DOMAIN}/mcp-events/${created.id}`);
    const regsBefore = oauth.registrations;

    const started = (await (await req("POST", `/api/mcp-connections/${created.id}/oauth/start`, DOMAIN)).json()) as { url: string; redirectUri: string };
    const start = new URL(started.url);
    expect(started.redirectUri).toBe(`${DOMAIN}/connectors/mcp/callback`);
    expect(start.searchParams.get("redirect_uri")).toBe(`${DOMAIN}/connectors/mcp/callback`);
    expect(oauth.registrations).toBe(regsBefore + 1);
    oauth.challenge = start.searchParams.get("code_challenge") ?? "";
    // The app sends the browser back (cross-site navigation: no Origin, Host as nginx forwards it).
    const back = await detectApp.request(`/connectors/mcp/callback?code=good-code&state=${encodeURIComponent(start.searchParams.get("state")!)}`, {
      headers: { cookie: detectCookie, host: "steward.sujal.info", "x-forwarded-proto": "https" },
    });
    expect(back.headers.get("location")).toBe("/connectors?app_connected=Docs");
    expect(oauth.lastTokenRequest?.get("redirect_uri")).toBe(`${DOMAIN}/connectors/mcp/callback`);

    // Same address again: the registration and the tokens are reused.
    expect(await (await req("POST", `/api/mcp-connections/${created.id}/oauth/start`, DOMAIN)).json()).toMatchObject({ connected: true });
    expect(oauth.registrations).toBe(regsBefore + 1);

    // Opened at localhost instead: the client registered for the domain can't use this redirect.
    const local = (await (await req("POST", `/api/mcp-connections/${created.id}/oauth/start`, LOCAL)).json()) as { url: string; redirectUri: string };
    expect(local.redirectUri).toBe(`${LOCAL}/connectors/mcp/callback`);
    expect(new URL(local.url).searchParams.get("redirect_uri")).toBe(`${LOCAL}/connectors/mcp/callback`);
    expect(oauth.registrations).toBe(regsBefore + 2);
  });
});
