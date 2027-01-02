import { structured } from "@steward/brain";
import { type DB, integrations, llmUsage as usage, modelConnections, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { asOwner } from "../src/chatgpt-plan.ts";
import { RuntimeConfig } from "../src/config.ts";
import { decryptJson } from "../src/crypto.ts";
import {
  CHATGPT_REDIRECT_URI,
  CHATGPT_SCOPE,
  ChatGptSignIns,
  DYNAMIC_CLIENT_ID,
  TERMINAL_REFRESH_CODES,
  chatgptAuthorizeUrl,
  parseChatGptCallback,
  redactTokens,
} from "../src/integrations/chatgpt-signin.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import pino from "pino";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { ModelsError, ModelsManager } from "../src/model-connections.ts";
import { createTaskBudget } from "../src/tasks/budget.ts";
import { textStream } from "../../../packages/brain/test/fixtures/chatgpt-sse.ts";

let db: DB;
let close: () => Promise<void>;
let store: IntegrationStore;
const SECRET = "c".repeat(40);
const ISSUED = "oaiapp_test123";
const REVOKE_URL = "https://auth.openai.com/oauth/revoke";
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "UTC" });
  store = new IntegrationStore(db, SECRET);
  keys = await generateKeyPair("RS256");
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" }] });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(modelConnections);
  await db.delete(integrations);
  await db.delete(usage);
});

const idToken = (claims: Record<string, unknown>, opts: { aud?: string; iss?: string; exp?: string | number } = {}) =>
  new SignJWT({ email: "owner@example.com", email_verified: true, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(opts.iss ?? "https://auth.openai.com")
    .setAudience(opts.aud ?? ISSUED)
    .setSubject("user-sub-1")
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "1h")
    .sign(keys.privateKey);

// The fake token endpoint signs ID tokens with the nonce of the sign-in attempt in flight.
let lastNonce = "";
const origStart = ModelsManager.prototype.chatgptStart;
ModelsManager.prototype.chatgptStart = async function (this: ModelsManager, ...a: Parameters<typeof origStart>) {
  const r = await origStart.apply(this, a);
  lastNonce = new URL(r.url).searchParams.get("nonce") ?? "";
  return r;
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

interface Call {
  url: string;
  method: string;
  auth: string | null;
  form?: Record<string, string>;
  body?: Record<string, unknown>;
}

/** A fake OpenAI: token endpoint, revocation, model list and Responses. */
function fakeOpenAI(o: { nonce?: () => string; scope?: string; token?: (form: Record<string, string>, n: number) => Response | Promise<Response>; responses?: (body: Record<string, unknown>, n: number) => Response; revoke?: () => Response } = {}) {
  const calls: Call[] = [];
  let tokenN = 0;
  let respN = 0;
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    const call: Call = { url, method, auth: h.get("authorization") };
    if (typeof init?.body === "string") {
      if (h.get("content-type")?.includes("x-www-form-urlencoded")) call.form = Object.fromEntries(new URLSearchParams(init.body));
      else call.body = JSON.parse(init.body) as Record<string, unknown>;
    }
    calls.push(call);
    if (url === "https://auth.openai.com/api/accounts/oauth/token") {
      tokenN++;
      if (o.token) return o.token(call.form!, tokenN);
      const refresh = call.form!.grant_type === "refresh_token";
      return json(200, {
        access_token: `access-${tokenN}`,
        refresh_token: `refresh-${tokenN}`,
        ...(!refresh && { id_token: await idToken({ nonce: o.nonce?.() ?? lastNonce }) }),
        token_type: "Bearer",
        expires_in: 3600,
        scope: o.scope ?? "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke",
      });
    }
    if (url === REVOKE_URL) return o.revoke?.() ?? new Response("", { status: 200 });
    if (url === "https://api.openai.com/v1/models") {
      return json(200, {
        models: [
          { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list" },
          { slug: "internal", display_name: "Internal", visibility: "hide" },
          { slug: "gpt-6-luna", display_name: "GPT-6 Luna", visibility: "list" },
        ],
      });
    }
    if (url === "https://api.openai.com/v1/responses") {
      respN++;
      return o.responses?.(call.body!, respN) ?? new Response(textStream(String(call.body!.model), JSON.stringify({ ok: true })), { headers: { "content-type": "text/event-stream" } });
    }
    return json(404, { error: { message: `no route ${url}` } });
  });
  return { fetch: fetchFn as unknown as (u: string, i?: RequestInit) => Promise<Response>, calls };
}

async function manager(net: ReturnType<typeof fakeOpenAI>, now?: () => Date) {
  const config = await RuntimeConfig.load(store, {});
  return ModelsManager.load({
    db,
    secret: SECRET,
    config,
    store,
    env: {},
    fetch: net.fetch,
    checkTimeoutMs: 2_000,
    ...(now && { now }),
    chatgpt: { jwks, discovery: { issuer: "https://auth.openai.com", jwks_uri: "https://auth.openai.com/.well-known/jwks.json", revocation_endpoint: REVOKE_URL }, loopback: false, revokeBackoffMs: 0 },
  });
}

const params = (url: string) => Object.fromEntries(new URL(url).searchParams);
const callback = (q: Record<string, string>) => `http://127.0.0.1:1455/auth/callback?${new URLSearchParams(q)}`;

/** Start, then come back with a code (and the issued client id on a new registration). */
async function signIn(m: ModelsManager, extra: Record<string, string> = {}) {
  const start = params((await m.chatgptStart()).url);
  const conn = await m.chatgptFinish(callback({ code: "auth-code-1", state: start.state!, scope: CHATGPT_SCOPE, ...(start.client_id === DYNAMIC_CLIENT_ID && { client_id: ISSUED }), ...extra }));
  return { start, conn };
}

describe("authorize URL", () => {
  it("first sign-in: dynamic_agent_client, host id, agent name, exact scope/resource/redirect, PKCE S256", async () => {
    let nonce = "";
    const net = fakeOpenAI({ nonce: () => nonce });
    const m = await manager(net);
    const p = params((await m.chatgptStart()).url);
    expect(new URL((await m.chatgptStart()).url).origin + new URL((await m.chatgptStart()).url).pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    expect(p).toMatchObject({
      response_type: "code",
      client_id: "dynamic_agent_client",
      agent_name_hint: "Steward",
      redirect_uri: "http://127.0.0.1:1455/auth/callback",
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      resource: "https://api.openai.com/v1",
      code_challenge_method: "S256",
    });
    expect(p.ext_agent_host_id).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(p.code_challenge).toMatch(/^[\w-]{43}$/);
    expect(p.state).toBeTruthy();
    expect(p.nonce).toBeTruthy();
    expect(p).not.toHaveProperty("id_token_hint");
    // The host id is stable across attempts.
    expect(params((await m.chatgptStart()).url).ext_agent_host_id).toBe(p.ext_agent_host_id);
    nonce = p.nonce!;
  });

  it("returning sign-in: the issued client id with hints, no agent name; new account → dynamic again", () => {
    const base = { hostId: "urn:uuid:00000000-0000-4000-8000-000000000000", state: "s", nonce: "n", challenge: "c".repeat(43) };
    const p = params(chatgptAuthorizeUrl({ ...base, clientId: ISSUED, idTokenHint: "eyJ.hint", loginHint: "owner@example.com" }));
    expect(p).toMatchObject({ client_id: ISSUED, id_token_hint: "eyJ.hint", login_hint: "owner@example.com", ext_agent_host_id: base.hostId });
    expect(p).not.toHaveProperty("agent_name_hint");
    expect(p).not.toHaveProperty("prompt");
    expect(params(chatgptAuthorizeUrl({ ...base, clientId: ISSUED, consent: true })).prompt).toBe("consent");
    const first = params(chatgptAuthorizeUrl({ ...base, clientId: DYNAMIC_CLIENT_ID, idTokenHint: "x", loginHint: "y" }));
    expect(first).not.toHaveProperty("id_token_hint");
    expect(first).not.toHaveProperty("login_hint");
  });
});

describe("pasted callback", () => {
  const signIns = () => new ChatGptSignIns();
  const start = (s: ChatGptSignIns, clientId = DYNAMIC_CLIENT_ID) => s.start({ clientId, redirectUri: CHATGPT_REDIRECT_URI }, 1_000);

  it("accepts the good address (127.0.0.1 or localhost) once, with the issued client id", () => {
    const s = signIns();
    const p = start(s);
    const r = parseChatGptCallback(callback({ code: "c1", state: p.state, client_id: ISSUED }), s, 2_000);
    expect(r).toMatchObject({ code: "c1", clientId: ISSUED });
    expect(r.pending.verifier).toBe(p.verifier);
    expect(() => parseChatGptCallback(callback({ code: "c1", state: p.state, client_id: ISSUED }), s, 2_000)).toThrow(/expired or was already used/);
    const p2 = start(s);
    expect(parseChatGptCallback(`http://localhost:1455/auth/callback?code=c&state=${p2.state}&client_id=${ISSUED}`, s, 2_000).code).toBe("c");
  });

  it.each([
    ["not a URL", () => "hello", /isn't a web address/],
    ["another host", (st: string) => `http://example.com:1455/auth/callback?code=c&state=${st}`, /isn't the one ChatGPT sends you back to/],
    ["https", (st: string) => `https://127.0.0.1:1455/auth/callback?code=c&state=${st}`, /isn't the one/],
    ["another port", (st: string) => `http://127.0.0.1:8080/auth/callback?code=c&state=${st}`, /isn't the one/],
    ["another path", (st: string) => `http://127.0.0.1:1455/callback?code=c&state=${st}`, /doesn't look like/],
    ["unknown state", () => callback({ code: "c", state: "nope" }), /expired or was already used/],
    ["access denied", (st: string) => callback({ error: "access_denied", state: st }), /cancelled/],
    ["no code", (st: string) => callback({ state: st, client_id: ISSUED }), /no sign-in code/],
    ["no issued client id on a new registration", (st: string) => callback({ code: "c", state: st }), /didn't finish registering/],
    ["dynamic_agent_client as the issued id", (st: string) => callback({ code: "c", state: st, client_id: DYNAMIC_CLIENT_ID }), /didn't finish registering/],
  ])("rejects %s", (_name, url, msg) => {
    const s = signIns();
    const p = start(s);
    expect(() => parseChatGptCallback(url(p.state), s, 2_000)).toThrow(msg);
  });

  it("rejects an expired state (15 min) and a different client id on a returning sign-in", () => {
    const s = signIns();
    const p = start(s);
    expect(() => parseChatGptCallback(callback({ code: "c", state: p.state, client_id: ISSUED }), s, 1_000 + 15 * 60_000 + 1)).toThrow(/expired/);
    const r = start(s, ISSUED);
    expect(() => parseChatGptCallback(callback({ code: "c", state: r.state, client_id: "oaiapp_other" }), s, 2_000)).toThrow(/different registration/);
    const ok = start(s, ISSUED);
    expect(parseChatGptCallback(callback({ code: "c", state: ok.state }), s, 2_000).clientId).toBe(ISSUED);
  });
});

describe("sign-in: token exchange, ID token, scopes", () => {
  it("exchanges with the issued client id, PKCE verifier, redirect and resource; saves tokens encrypted and lists models", async () => {
    let nonce = "";
    const net = fakeOpenAI({ nonce: () => nonce });
    const m = await manager(net);
    const p = params((await m.chatgptStart()).url);
    nonce = p.nonce!;
    const conn = await m.chatgptFinish(callback({ code: "auth-code-1", state: p.state!, client_id: ISSUED }));
    const ex = net.calls.find((c) => c.form?.grant_type === "authorization_code")!;
    expect(ex.form).toEqual({ grant_type: "authorization_code", client_id: ISSUED, code: "auth-code-1", code_verifier: expect.stringMatching(/^[\w-]{43}$/), redirect_uri: "http://127.0.0.1:1455/auth/callback", resource: "https://api.openai.com/v1" });
    expect(ex.form!.client_id).not.toBe(DYNAMIC_CLIENT_ID);
    expect(conn).toMatchObject({ provider: "chatgpt", status: "ok", modelsSource: "account", hasKey: true, fields: {}, plan: { signedIn: true, planUsage: true, email: "owner@example.com", limited: false, welcomePending: true } });
    expect(conn.models.map((x) => [x.id, x.name, x.recommended])).toEqual([
      ["gpt-6.2-sol", "GPT-6.2 Sol", "main"],
      ["gpt-6-luna", "GPT-6 Luna", "fast"],
    ]);
    expect(net.calls.find((c) => c.url.endsWith("/v1/models"))!.auth).toBe("Bearer access-1");
    expect(JSON.stringify(m.view())).not.toMatch(/access-1|refresh-1|eyJ/);
    const [row] = await db.select().from(modelConnections);
    const saved = decryptJson<Record<string, string>>(SECRET, row!.fieldsEnc!);
    expect(saved).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1", clientId: ISSUED, subject: "user-sub-1", planUsage: "on" });
    // The registration keeps the issued client id; the next sign-in reuses it with hints.
    const next = params((await m.chatgptStart()).url);
    expect(next).toMatchObject({ client_id: ISSUED, login_hint: "owner@example.com", ext_agent_host_id: p.ext_agent_host_id });
    expect(next.id_token_hint).toMatch(/^eyJ/);
    // The welcome shows once.
    await m.chatgptWelcomeSeen();
    expect(m.view().connections[0]!.plan!.welcomePending).toBe(false);
  });

  it.each([
    ["a wrong nonce", { nonce: "other" }, {}],
    ["a wrong audience", {}, { aud: "oaiapp_someone_else" }],
    ["a wrong issuer", {}, { iss: "https://evil.example" }],
    ["an expired token", {}, { exp: Math.floor(Date.now() / 1000) - 3600 }],
  ])("rejects an ID token with %s and saves nothing", async (_n, claims, opts) => {
    const net = fakeOpenAI({
      token: async () => json(200, { access_token: "a", refresh_token: "r", id_token: await idToken({ nonce: lastNonce, ...claims }, opts), expires_in: 3600, scope: CHATGPT_SCOPE }),
    });
    const m = await manager(net);
    const p = params((await m.chatgptStart()).url);
    await expect(m.chatgptFinish(callback({ code: "c", state: p.state!, client_id: ISSUED }))).rejects.toBeInstanceOf(ModelsError);
    expect(await db.select().from(modelConnections)).toHaveLength(0);
  });

  it("without chatgpt.tokens.use.direct: keeps the sign-in, marks plan usage disabled, offers re-consent, refuses inference", async () => {
    let nonce = "";
    const net = fakeOpenAI({ nonce: () => nonce, scope: "openid profile email offline_access" });
    const m = await manager(net);
    const p = params((await m.chatgptStart()).url);
    nonce = p.nonce!;
    const conn = await m.chatgptFinish(callback({ code: "c", state: p.state!, client_id: ISSUED }));
    expect(conn.plan).toMatchObject({ signedIn: true, planUsage: false, welcomePending: false });
    expect(conn.status).toBe("error");
    expect(net.calls.some((c) => c.url.endsWith("/v1/models"))).toBe(false);
    expect(params((await m.chatgptStart({ consent: true })).url)).toMatchObject({ client_id: ISSUED, prompt: "consent", scope: CHATGPT_SCOPE });
    const token = m.plan.accessToken(conn.id);
    await expect(token).rejects.toMatchObject({ kind: "plan_disabled" });
  });

  it("a returning sign-in as a different account is rejected before anything is replaced", async () => {
    let nonce = "";
    let sub = "user-sub-1";
    const net = fakeOpenAI({
      token: async (form) => json(200, { access_token: "a", refresh_token: "r", id_token: await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer("https://auth.openai.com").setAudience(form.client_id!).setSubject(sub).setIssuedAt().setExpirationTime("1h").sign(keys.privateKey), expires_in: 3600, scope: CHATGPT_SCOPE }),
    });
    const m = await manager(net);
    let p = params((await m.chatgptStart()).url);
    nonce = p.nonce!;
    await m.chatgptFinish(callback({ code: "c", state: p.state!, client_id: ISSUED }));
    sub = "someone-else";
    p = params((await m.chatgptStart()).url);
    nonce = p.nonce!;
    await expect(m.chatgptFinish(callback({ code: "c2", state: p.state! }))).rejects.toThrow(/different ChatGPT account/);
  });
});

/** A signed-in manager (tokens access-1/refresh-1, expiring in 1 h from `clock`). */
async function signedIn(opts: Parameters<typeof fakeOpenAI>[0] = {}, clock = { t: Date.now() }) {
  const net = fakeOpenAI(opts);
  const m = await manager(net, () => new Date(clock.t));
  const p = params((await m.chatgptStart()).url);
  const conn = await m.chatgptFinish(callback({ code: "c", state: p.state!, client_id: ISSUED }));
  return { m, net, conn, clock };
}

describe("tokens: refresh", () => {
  it("reuses a fresh token, refreshes near expiry once for parallel callers, saves the rotation", async () => {
    const { m, net, conn, clock } = await signedIn();
    expect(await m.plan.accessToken(conn.id)).toBe("access-1");
    clock.t += 58 * 60_000; // 2 minutes left: inside the 5-minute window
    const [a, b, c] = await Promise.all([m.plan.accessToken(conn.id), m.plan.accessToken(conn.id), m.plan.accessToken(conn.id)]);
    expect([a, b, c]).toEqual(["access-2", "access-2", "access-2"]);
    const refreshes = net.calls.filter((x) => x.form?.grant_type === "refresh_token");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.form).toEqual({ grant_type: "refresh_token", client_id: ISSUED, refresh_token: "refresh-1", resource: "https://api.openai.com/v1" });
    const [row] = await db.select().from(modelConnections);
    expect(decryptJson<Record<string, string>>(SECRET, row!.fieldsEnc!)).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2", idToken: expect.stringMatching(/^eyJ/) });
  });

  it("honours earliest_refresh_at while the token is still valid", async () => {
    const clock = { t: Date.now() };
    let nonce = "";
    const net = fakeOpenAI({
      nonce: () => nonce,
      token: async (form) =>
        form.grant_type === "authorization_code"
          ? json(200, { access_token: "access-1", refresh_token: "refresh-1", id_token: await idToken({ nonce }), expires_in: 3600, scope: CHATGPT_SCOPE, earliest_refresh_at: Math.floor(clock.t / 1000) + 3590 })
          : json(200, { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
    });
    const m = await manager(net, () => new Date(clock.t));
    const p = params((await m.chatgptStart()).url);
    nonce = p.nonce!;
    const conn = await m.chatgptFinish(callback({ code: "c", state: p.state!, client_id: ISSUED }));
    clock.t += 58 * 60_000;
    expect(await m.plan.accessToken(conn.id)).toBe("access-1");
    clock.t += 2 * 60_000 - 1000; // past earliest_refresh_at, 1 s before expiry
    expect(await m.plan.accessToken(conn.id)).toBe("access-2");
  });

  it.each([...TERMINAL_REFRESH_CODES])("%s clears the tokens and asks to sign in again (client and host id kept)", async (code) => {
    const clock = { t: Date.now() };
    let mode = "ok";
    void mode;
    const { m, conn } = await signedIn(
      {
        token: async (form) => {
          if (form.grant_type === "authorization_code") return json(200, { access_token: "access-1", refresh_token: "refresh-1", id_token: await idToken({ nonce: lastNonce }), expires_in: 3600, scope: CHATGPT_SCOPE });
          return mode === "ok" ? json(200, { access_token: "x", refresh_token: "y", expires_in: 3600 }) : json(400, { error: code, error_description: "nope" });
        },
      },
      clock,
    );
    mode = "fail";
    clock.t += 2 * 3600_000;
    await expect(m.plan.accessToken(conn.id)).rejects.toMatchObject({ kind: "signed_out" });
    const c = m.view().connections[0]!;
    expect(c.status).toBe("needs_signin");
    expect(c.plan!.signedIn).toBe(false);
    const [row] = await db.select().from(modelConnections);
    const f = decryptJson<Record<string, string>>(SECRET, row!.fieldsEnc!);
    expect(f).not.toHaveProperty("refreshToken");
    expect(f).not.toHaveProperty("accessToken");
    expect(f.clientId).toBe(ISSUED);
    const reg = await store.get<{ hostId: string; clientId: string }>("chatgpt");
    expect(reg!.credentials).toMatchObject({ clientId: ISSUED, hostId: expect.stringMatching(/^urn:uuid:/) });
  });

  it("a temporary failure never erases credentials", async () => {
    const clock = { t: Date.now() };
    let down = false;
    const { m, conn } = await signedIn(
      {
        token: async (form) => {
          if (form.grant_type === "authorization_code") return json(200, { access_token: "access-1", refresh_token: "refresh-1", id_token: await idToken({ nonce: lastNonce }), expires_in: 3600, scope: CHATGPT_SCOPE });
          if (down) return json(503, { error: "temporarily_unavailable" });
          return json(200, { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
        },
      },
      clock,
    );
    down = true;
    clock.t += 58 * 60_000; // near expiry but still valid: keep using it
    expect(await m.plan.accessToken(conn.id)).toBe("access-1");
    clock.t += 10 * 60_000; // expired
    await expect(m.plan.accessToken(conn.id)).rejects.toMatchObject({ kind: "unavailable" });
    const [row] = await db.select().from(modelConnections);
    expect(decryptJson<Record<string, string>>(SECRET, row!.fieldsEnc!)).toMatchObject({ refreshToken: "refresh-1" });
    expect(m.view().connections[0]!.plan!.signedIn).toBe(true);
    down = false;
    expect(await m.plan.accessToken(conn.id)).toBe("access-2");
  });
});

describe("sign-out and removal revoke", () => {
  it("sign out revokes the refresh token with the issued client id and clears tokens", async () => {
    const { m, net, conn } = await signedIn();
    const r = await m.chatgptSignOut(conn.id);
    expect(r.revoked).toBe(true);
    expect(net.calls.find((c) => c.url === REVOKE_URL)!.form).toEqual({ token: "refresh-1", token_type_hint: "refresh_token", client_id: ISSUED });
    expect(r.connection).toMatchObject({ status: "needs_signin", plan: { signedIn: false } });
  });

  it("an unconfirmed revocation still signs out here and says so", async () => {
    const { m, conn } = await signedIn({ revoke: () => new Response("", { status: 503 }) });
    const r = await m.chatgptSignOut(conn.id);
    expect(r.revoked).toBe(false);
    expect(r.connection.error).toMatch(/didn't confirm/);
    expect(r.connection.plan!.signedIn).toBe(false);
  });

  it("removing the connection revokes first", async () => {
    const { m, net, conn } = await signedIn();
    expect(await m.remove(conn.id)).toEqual({ revoked: true });
    expect(net.calls.some((c) => c.url === REVOKE_URL)).toBe(true);
    expect(m.view().connections).toHaveLength(0);
  });
});

describe("runtime: selection, check, usage limit, $0 cost", () => {
  const limit429 = () => json(429, { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit reached", param: null } }, { "x-request-id": "req_L" });

  it("select + check run through the Responses adapter with a fresh bearer", async () => {
    const { m, net, conn } = await signedIn();
    const r = await m.select({ connectionId: conn.id, model: "gpt-6.2-sol" });
    expect(r).toMatchObject({ ok: true, selection: { connectionId: conn.id, model: "gpt-6.2-sol", fastModel: "gpt-6-luna" } });
    const call = net.calls.find((c) => c.url === "https://api.openai.com/v1/responses")!;
    expect(call.auth).toBe("Bearer access-1");
    expect(call.body).toMatchObject({ model: "gpt-6.2-sol", store: false, stream: true });
    expect(call.body).not.toHaveProperty("max_output_tokens");
  });

  it("records plan usage at $0 with its tokens", async () => {
    const { m, conn } = await signedIn();
    await m.select({ connectionId: conn.id, model: "gpt-6.2-sol" });
    const client = m.buildActive().client;
    const out = await structured({ db, client }, { route: { model: "x", maxTokens: 100, effort: "low", tier: "fast" } as never, routeName: "classify", system: "s", user: "u", schema: z.object({ ok: z.boolean() }) });
    expect(out).toEqual({ ok: true });
    const rows = await db.select().from(usage);
    expect(rows.at(-1)).toMatchObject({ route: "classify", model: "gpt-6-luna", inputTokens: 12, outputTokens: 3, costUsd: 0 });
  });

  it("a 429 usage limit sets the limit state, pauses background requests and task runs; the owner's retry goes out; success clears it", async () => {
    let limited = false;
    const { m, net, conn } = await signedIn({ responses: (body) => (limited ? limit429() : new Response(textStream(String(body.model), JSON.stringify({ ok: true })), { headers: { "content-type": "text/event-stream" } })) });
    await m.select({ connectionId: conn.id, model: "gpt-6.2-sol" });
    limited = true;
    const client = () => m.buildActive().client;
    const call = () => structured({ db, client: client() }, { route: { model: "x", maxTokens: 50, effort: "low", tier: "fast" } as never, routeName: "heartbeat", system: "s", user: "u", schema: z.object({ ok: z.boolean() }) });

    const before = net.calls.filter((c) => c.url.endsWith("/responses")).length;
    const err = (await call().catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("Usage limit reached · Manage usage");
    await vi.waitFor(() => expect(m.view().connections[0]!.status).toBe("usage_limit"));
    expect(m.view().connections[0]!.plan!.limited).toBe(true);
    expect(m.buildActive().error).toMatch(/Usage limit reached/);
    const afterFirst = net.calls.filter((c) => c.url.endsWith("/responses")).length;
    expect(afterFirst - before).toBe(1); // the SDK's retries were answered locally

    // Background: refused without calling OpenAI.
    await expect(call()).rejects.toThrow(/Usage limit reached/);
    expect(net.calls.filter((c) => c.url.endsWith("/responses")).length).toBe(afterFirst);
    // Task runs don't start.
    expect(m.pausedReason()).toMatch(/Usage limit reached/);
    const budget = createTaskBudget({ db, limits: () => ({ dailyBudgetUsd: 5, proactiveBudgetUsd: 1 }) as never, paused: () => m.pausedReason() });
    expect(budget.paused?.()).toMatch(/Usage limit reached/);

    // The owner's retry goes out (and is still limited: one request, not three).
    await expect(asOwner(() => call())).rejects.toThrow(/Usage limit reached/);
    expect(net.calls.filter((c) => c.url.endsWith("/responses")).length).toBe(afterFirst + 1);

    // Limit lifted: the owner's next request succeeds and clears the pause.
    limited = false;
    expect(await asOwner(() => call())).toEqual({ ok: true });
    await vi.waitFor(() => expect(m.view().connections[0]!.status).toBe("ok"));
    expect(m.pausedReason()).toBeNull();
  });

  it("a check that hits the limit shows the limit state, not a generic error", async () => {
    const { m, conn } = await signedIn({ responses: () => limit429() });
    const r = await m.select({ connectionId: conn.id, model: "gpt-6.2-sol" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("Usage limit reached · Manage usage");
    expect(r.error).not.toContain("add the key again");
    expect(m.view().connections[0]!.status).toBe("usage_limit");
  });

  it("can't be created from a key form, and never leaks tokens in errors", async () => {
    const net = fakeOpenAI();
    const m = await manager(net);
    await expect(m.create({ provider: "chatgpt", fields: {} })).rejects.toThrow(/Continue with ChatGPT/);
    expect(redactTokens("token eyJabcdefgh.ijklmnopq.rstuvwxyz and refresh-secret-1", ["refresh-secret-1"])).toBe("token [redacted] and [redacted]");
  });
});

describe("/api/models/chatgpt routes", () => {
  it("need the owner's session; start → finish → welcome-seen → signout over HTTP", async () => {
    const net = fakeOpenAI();
    const m = await manager(net);
    const config = await RuntimeConfig.load(store, {});
    const app = createHttpApp({ db, env: { APP_SECRET: SECRET, PUBLIC_URL: "http://localhost:8080" }, store, google: { publicUrl: "http://localhost:8080" }, log: pino({ level: "silent" }), config, models: m });
    expect((await app.request("/api/models/chatgpt/start", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBe(401);
    const link = await createLoginLink(db, "http://localhost:8080");
    const login = await app.request(`/auth/callback?token=${new URL(link).searchParams.get("token")}`);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const call = (path: string, body: unknown = {}) => app.request(path, { method: "POST", body: JSON.stringify(body), headers: { cookie, "content-type": "application/json" } });

    const { url } = (await (await call("/api/models/chatgpt/start")).json()) as { url: string };
    const p = params(url);
    expect(p.client_id).toBe(DYNAMIC_CLIENT_ID);
    const bad = await call("/api/models/chatgpt/finish", { url: "http://127.0.0.1:1455/auth/callback?code=x&state=nope" });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: string }).error).toMatch(/expired or was already used/);
    const conn = (await (await call("/api/models/chatgpt/finish", { url: callback({ code: "c", state: p.state!, client_id: ISSUED }) })).json()) as { id: string; plan: { welcomePending: boolean } };
    expect(conn.plan.welcomePending).toBe(true);
    expect((await call("/api/models/chatgpt/welcome-seen")).status).toBe(200);
    const out = (await (await call("/api/models/chatgpt/signout", { connectionId: conn.id })).json()) as { revoked: boolean; connection: { status: string } };
    expect(out).toMatchObject({ revoked: true, connection: { status: "needs_signin" } });
  });
});

describe("failure alerts", () => {
  it("raise a ChatGPT problem for the usage limit and for a sign-out, nothing otherwise", async () => {
    const { currentProblems } = await import("../src/alerts.ts");
    const now = new Date();
    expect((await currentProblems(db, { chatgpt: () => ({ status: "usage_limit" }) }, now))[0]).toMatchObject({ key: "chatgpt", kind: "chatgpt", title: "ChatGPT usage limit reached", detail: expect.stringContaining("https://chatgpt.com/settings/usage") });
    expect((await currentProblems(db, { chatgpt: () => ({ status: "needs_signin" }) }, now))[0]).toMatchObject({ title: "Signed out of ChatGPT" });
    expect(await currentProblems(db, { chatgpt: () => ({ status: "ok" }) }, now)).toEqual([]);
    expect(await currentProblems(db, { chatgpt: () => null }, now)).toEqual([]);
  });
});
