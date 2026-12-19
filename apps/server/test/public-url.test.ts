import { type DB, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RuntimeConfig } from "../src/config.ts";
import { fallbackPublicUrl, loadEnv } from "../src/env.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { GoogleSignIns } from "../src/integrations/google-client.ts";
import { type GoogleConfig, type TokenExchange, beginGoogleSignIn, completeGoogleAuth } from "../src/integrations/google.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { PublicUrl, detectOrigin, explicitAddress, isLoopbackUrl, parseOrigin, requestOrigin, validHost } from "../src/public-url.ts";

const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-20T05:00:00Z");
const LOCAL = "http://localhost:8080";
const DOMAIN = "https://steward.sujal.info";
const OWN = { clientId: "own-456.apps.googleusercontent.com", clientSecret: "own-secret" };

/** A request as Hono sees it: headers (case-insensitive) and the URL the server built. */
const req = (headers: Record<string, string>, url = "http://127.0.0.1:8080/api/x") => {
  const h = new Headers(headers);
  return { req: { header: (n: string) => h.get(n) ?? undefined, url } };
};

describe("requestOrigin", () => {
  it("prefers the browser's Origin, then a same-origin Referer, then forwarded headers, then Host", () => {
    const all = {
      origin: "https://steward.sujal.info",
      referer: "https://ref.example.com/today",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "fwd.example.com",
      host: "127.0.0.1:8080",
    };
    expect(detectOrigin(req(all))).toEqual({ origin: DOMAIN, source: "origin" });
    const { origin: _o, ...noOrigin } = all;
    expect(detectOrigin(req({ ...noOrigin, "sec-fetch-site": "same-origin" }))).toEqual({ origin: "https://ref.example.com", source: "referer" });
    expect(detectOrigin(req(noOrigin))).toEqual({ origin: "https://fwd.example.com", source: "forwarded" }); // Referer only counts when same-origin
    const { referer: _r, "x-forwarded-host": _f, ...protoOnly } = noOrigin;
    expect(detectOrigin(req(protoOnly))).toEqual({ origin: "https://127.0.0.1:8080", source: "forwarded" }); // nginx sets only X-Forwarded-Proto
    expect(detectOrigin(req({ host: "localhost:8080" }))).toEqual({ origin: LOCAL, source: "host" });
    expect(requestOrigin(req({ host: "steward.lan" }, "https://steward.lan/api"))).toBe("https://steward.lan"); // the request's own scheme
  });

  it("ignores an Origin or Referer from another site", () => {
    const cross = { origin: "https://evil.example", referer: "https://accounts.google.com/", "sec-fetch-site": "cross-site", host: "steward.sujal.info", "x-forwarded-proto": "https" };
    expect(requestOrigin(req(cross))).toBe(DOMAIN);
    expect(requestOrigin(req({ ...cross, "sec-fetch-site": "same-site" }))).toBe(DOMAIN);
  });

  it("takes the first value of comma lists", () => {
    expect(requestOrigin(req({ "x-forwarded-proto": "https, http", "x-forwarded-host": "steward.sujal.info, internal:8080", host: "127.0.0.1:8080" }))).toBe(DOMAIN);
  });

  it("rejects bad values and falls through to the next source", () => {
    expect(requestOrigin(req({ origin: "null", host: "localhost:8080" }))).toBe(LOCAL);
    expect(requestOrigin(req({ origin: "javascript:alert(1)", host: "localhost:8080" }))).toBe(LOCAL);
    expect(requestOrigin(req({ origin: "https://a.example/path", host: "localhost:8080" }))).toBe(LOCAL);
    expect(requestOrigin(req({ "x-forwarded-host": "evil.example/path", host: "localhost:8080" }))).toBe(LOCAL);
    expect(requestOrigin(req({ "x-forwarded-host": "user@evil.example", host: "localhost:8080" }))).toBe(LOCAL);
    expect(requestOrigin(req({ "x-forwarded-proto": "gopher", host: "localhost:8080" }))).toBe(LOCAL);
    expect(requestOrigin(req({ host: "a b" }))).toBeNull();
    expect(requestOrigin(req({ host: "x.example:99999" }))).toBeNull();
    expect(requestOrigin(req({}))).toBeNull();
  });

  it("validates hosts and origins", () => {
    expect(validHost("Steward.Example.com:8443")).toBe("steward.example.com:8443");
    expect(validHost("[::1]:8080")).toBe("[::1]:8080");
    for (const bad of ["", "a/b", "a?b", "a@b", "-a.com", "a..com", "a.com:"]) expect(validHost(bad)).toBeNull();
    expect(parseOrigin("https://steward.sujal.info/")).toBe(DOMAIN);
    for (const bad of ["ftp://x.com", "https://u:p@x.com", "https://x.com/a", "https://x.com?a=1", "https://x.com#a", "x.com"]) expect(parseOrigin(bad)).toBeNull();
    expect(isLoopbackUrl("http://localhost:8081")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1:8080")).toBe(true);
    expect(isLoopbackUrl(DOMAIN)).toBe(false);
  });
});

describe("PUBLIC_URL is optional", () => {
  const base = { DATABASE_URL: "postgres://u:p@localhost:5432/s", APP_SECRET: "x".repeat(32) };
  it("tells set from default, and falls back to this machine on the published port", () => {
    const unset = loadEnv(base);
    expect(unset.PUBLIC_URL).toBe(LOCAL); // older callers still get the default
    expect(unset.PUBLIC_URL_SET).toBe(false);
    expect(fallbackPublicUrl(unset)).toBe(LOCAL);
    expect(fallbackPublicUrl(loadEnv({ ...base, STEWARD_PORT: "8081" }))).toBe("http://localhost:8081");
    expect(fallbackPublicUrl(loadEnv({ ...base, PUBLIC_URL: "", STEWARD_PORT: "8081" }))).toBe("http://localhost:8081");
    const set = loadEnv({ ...base, PUBLIC_URL: DOMAIN, STEWARD_PORT: "8081" });
    expect(set.PUBLIC_URL_SET).toBe(true);
    expect(fallbackPublicUrl(set)).toBe(DOMAIN);
  });
});

describe("PublicUrl", () => {
  it("explicit wins; otherwise the request, the last used address, then PUBLIC_URL", async () => {
    const explicit = new PublicUrl({ explicit: () => ({ url: "https://fixed.example.com/", source: "env" }), fallback: LOCAL });
    expect(explicit.forRequest(req({ origin: DOMAIN }))).toBe("https://fixed.example.com");
    expect(explicit.forBackground()).toBe("https://fixed.example.com");

    const auto = new PublicUrl({ fallback: "http://localhost:8081" });
    expect(auto.forRequest(req({ origin: DOMAIN }))).toBe(DOMAIN);
    expect(auto.forBackground()).toBe("http://localhost:8081"); // nothing seen yet
    expect(auto.forRequest(req({}))).toBe("http://localhost:8081");
    await auto.observe(req({ origin: DOMAIN }));
    expect(auto.forBackground()).toBe(DOMAIN);
    expect(auto.forRequest(req({}))).toBe(DOMAIN);
    expect(new PublicUrl().forBackground()).toBe(LOCAL);
  });

  it("login links use the background address, never the current request", async () => {
    const p = new PublicUrl({ fallback: LOCAL });
    await p.observe(req({ origin: DOMAIN }));
    expect(p.forBackground()).toBe(DOMAIN); // takes no request: a forged Host can't steer chat links
    const { db, close } = await createTestDb();
    try {
      expect(await createLoginLink(db, p.forBackground(), NOW)).toMatch(new RegExp(`^${DOMAIN}/auth/callback\\?token=`));
    } finally {
      await close();
    }
  });

  it("records only what the browser reported, and spaces out writes", async () => {
    const saved: Array<Record<string, unknown>> = [];
    const store = { save: async (_p: string, patch: { meta?: Record<string, unknown> }) => void saved.push(patch.meta!), get: async () => null } as unknown as IntegrationStore;
    let t = 0;
    const p = new PublicUrl({ store, now: () => t, persistEveryMs: 1000 });
    t = 5000;
    await p.observe(req({ host: "steward.sujal.info", "x-forwarded-proto": "https" })); // a proxy/Host value: not recorded
    expect(p.lastSeen()).toBeNull();
    await p.observe(req({ origin: DOMAIN }));
    await p.observe(req({ origin: DOMAIN })); // unchanged: no write
    expect(saved.map((m) => m.origin)).toEqual([DOMAIN]);
    t = 5100;
    await p.observe(req({ origin: LOCAL })); // within the spacing: memory now, written later
    expect(p.lastSeen()?.origin).toBe(LOCAL);
    expect(saved.length).toBe(1);
    await p.flush();
    expect(saved.map((m) => m.origin)).toEqual([DOMAIN, LOCAL]);
  });

  it("explicitAddress: a localhost PUBLIC_URL is only a fallback; the dashboard override counts", async () => {
    const { db, close } = await createTestDb();
    try {
      const store = new IntegrationStore(db, SECRET);
      const local = await RuntimeConfig.load(store, { PUBLIC_URL: LOCAL });
      expect(explicitAddress(local, LOCAL)()).toBeUndefined();
      expect(local.isEnvLocked("server", "publicUrl")).toBe(false); // the installer's old value doesn't lock the field
      await local.update("server", { publicUrl: "https://steward.sujal.info/" });
      expect(explicitAddress(local, LOCAL)()).toEqual({ url: DOMAIN, source: "dashboard" });
      await expect(local.update("server", { publicUrl: "https://x.com/path" })).rejects.toThrow(/no path/);

      const domain = await RuntimeConfig.load(store, { PUBLIC_URL: "https://env.example.com" });
      expect(domain.isEnvLocked("server", "publicUrl")).toBe(true);
      expect(explicitAddress(domain, "https://env.example.com")()).toEqual({ url: "https://env.example.com", source: "env" });
    } finally {
      await close();
    }
  });
});

describe("own Google client: redirect from the request, reused for the token exchange", () => {
  it("uses the origin given and keeps the exact redirect with the state", async () => {
    const google: GoogleConfig = { ...OWN, publicUrl: LOCAL };
    const signIns = new GoogleSignIns();
    const r = beginGoogleSignIn(google, signIns, { origin: DOMAIN, requestHost: "steward.sujal.info", nowMs: NOW.getTime() });
    expect(new URL(r.url).searchParams.get("redirect_uri")).toBe(`${DOMAIN}/connectors/google/callback`);
    const pending = signIns.take(r.state, NOW.getTime())!;
    const calls: Array<{ redirectUri: string }> = [];
    const exchange: TokenExchange = async (_sel, q) => (calls.push(q), { refreshToken: "1//r", scope: "openid", email: "me@example.com" });
    const { db, close } = await createTestDb();
    try {
      await completeGoogleAuth(google, new IntegrationStore(db, SECRET), "code", pending, exchange, NOW);
    } finally {
      await close();
    }
    expect(calls[0]!.redirectUri).toBe(`${DOMAIN}/connectors/google/callback`);
  });
});

describe("HTTP: a local install behind the user's own reverse proxy", () => {
  let db: DB;
  let close: () => Promise<void>;
  let store: IntegrationStore;
  let publicUrl: PublicUrl;
  let app: ReturnType<typeof createHttpApp>;
  let cookie: string;

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    await updateProfile(db, { timezone: "Asia/Kolkata" });
    store = new IntegrationStore(db, SECRET);
    // What the installer used to write for every local install.
    const config = await RuntimeConfig.load(store, { PUBLIC_URL: LOCAL });
    publicUrl = await PublicUrl.load({ explicit: explicitAddress(config, LOCAL), fallback: LOCAL, store, persistEveryMs: 0 });
    const google: GoogleConfig = {
      ...OWN,
      get publicUrl() {
        return publicUrl.forBackground();
      },
      port: 8080,
    };
    app = createHttpApp({ db, env: { APP_SECRET: SECRET, PUBLIC_URL: LOCAL }, config, store, google, log: pino({ level: "silent" }), publicUrl, now: () => NOW });
  });
  afterAll(() => close());

  const login = async (headers: Record<string, string>) => {
    const link = await createLoginLink(db, LOCAL, NOW);
    const res = await app.request(link.replace(LOCAL, ""), { headers });
    expect(res.status).toBe(302);
    return res.headers.get("set-cookie") ?? "";
  };
  /** A dashboard fetch from a browser on `origin` through nginx (Host and X-Forwarded-Proto forwarded). */
  const fromBrowser = (origin: string, extra: Record<string, string> = {}) => {
    const u = new URL(origin);
    return { cookie, origin, "sec-fetch-site": "same-origin", host: u.host, "x-forwarded-proto": u.protocol.replace(":", ""), "content-type": "application/json", ...extra };
  };

  it("session cookie: Secure behind https (X-Forwarded-Proto), plain on http://localhost", async () => {
    expect(await login({ host: "localhost:8080" })).not.toMatch(/Secure/i);
    const set = await login({ host: "steward.sujal.info", "x-forwarded-proto": "https" });
    expect(set).toMatch(/Secure/i);
    cookie = set.split(";")[0]!;
  });

  it("never learns the address from unauthenticated requests", async () => {
    await app.request("/api/today", { headers: { origin: "https://evil.example", "sec-fetch-site": "same-origin", host: "evil.example" } });
    await publicUrl.flush();
    expect(publicUrl.lastSeen()).toBeNull();
    expect((await store.get("public_url"))?.meta.origin).toBeUndefined();
  });

  it("the Google card's redirect URI follows the address the dashboard is open at", async () => {
    const google = async (origin: string) =>
      ((await (await app.request("/api/connectors", { headers: fromBrowser(origin) })).json()) as Array<{ id: string; meta: { redirectUri: string; publicUrl: unknown } }>).find(
        (c) => c.id === "google",
      )!.meta;
    expect(await google(DOMAIN)).toMatchObject({ redirectUri: `${DOMAIN}/connectors/google/callback`, publicUrl: null });
    expect(await google(LOCAL)).toMatchObject({ redirectUri: `${LOCAL}/connectors/google/callback`, publicUrl: null });
  });

  it("learns the last-used address from the owner's requests and keeps it across restarts", async () => {
    await app.request("/api/connectors", { headers: fromBrowser(DOMAIN) });
    await publicUrl.flush();
    expect(publicUrl.lastSeen()?.origin).toBe(DOMAIN);
    expect(publicUrl.forBackground()).toBe(DOMAIN); // what /login links in Telegram/WhatsApp now use
    const reloaded = await PublicUrl.load({ fallback: LOCAL, store });
    expect(reloaded.forBackground()).toBe(DOMAIN);
    const view = (await (await app.request("/api/public-url", { headers: fromBrowser(DOMAIN) })).json()) as Record<string, unknown>;
    expect(view).toMatchObject({ explicit: null, detected: DOMAIN, effective: DOMAIN, background: DOMAIN, lastSeen: { origin: DOMAIN } });
  });

  it("starts the own-client Google sign-in with the domain's callback (POST and the GET start link)", async () => {
    const r = (await (await app.request("/api/connectors/google/sign-in", { method: "POST", headers: fromBrowser(DOMAIN), body: "{}" })).json()) as { url: string; mode: string };
    expect(r.mode).toBe("redirect");
    expect(new URL(r.url).searchParams.get("redirect_uri")).toBe(`${DOMAIN}/connectors/google/callback`);
    // nginx without Host forwarding: the browser's Origin still decides.
    const r2 = (await (await app.request("/api/connectors/google/sign-in", { method: "POST", headers: fromBrowser(DOMAIN, { host: "127.0.0.1:8080", "x-forwarded-proto": "" }), body: "{}" })).json()) as {
      url: string;
    };
    expect(new URL(r2.url).searchParams.get("redirect_uri")).toBe(`${DOMAIN}/connectors/google/callback`);
    const nav = await app.request("/connectors/google/start", { headers: { cookie, host: "steward.sujal.info", "x-forwarded-proto": "https" } });
    expect(new URL(nav.headers.get("location")!).searchParams.get("redirect_uri")).toBe(`${DOMAIN}/connectors/google/callback`);
    const plain = (await (await app.request("/api/connectors/google/sign-in", { method: "POST", headers: fromBrowser(LOCAL), body: "{}" })).json()) as { url: string };
    expect(new URL(plain.url).searchParams.get("redirect_uri")).toBe(`${LOCAL}/connectors/google/callback`);
  });

  it("device endpoints use the address of the request", async () => {
    const r = (await (await app.request("/api/devices", { method: "POST", headers: fromBrowser(DOMAIN), body: JSON.stringify({ name: "Claude", kind: "mcp" }) })).json()) as {
      endpoints: { mcp: string };
    };
    expect(r.endpoints.mcp).toBe(`${DOMAIN}/mcp`);
  });

  it("an explicit address in Settings wins, and the Google card says so", async () => {
    const put = await app.request("/api/config/server", { method: "PUT", headers: fromBrowser(DOMAIN), body: JSON.stringify({ values: { publicUrl: "https://fixed.example.com" } }) });
    expect(put.status).toBe(200);
    const list = (await (await app.request("/api/connectors", { headers: fromBrowser(DOMAIN) })).json()) as Array<{ id: string; meta: Record<string, unknown> }>;
    expect(list.find((c) => c.id === "google")!.meta).toMatchObject({
      redirectUri: "https://fixed.example.com/connectors/google/callback",
      publicUrl: { url: "https://fixed.example.com", source: "dashboard" },
    });
    expect(publicUrl.forBackground()).toBe("https://fixed.example.com");
    await app.request("/api/config/server", { method: "PUT", headers: fromBrowser(DOMAIN), body: JSON.stringify({ values: { publicUrl: null } }) });
    expect(publicUrl.forBackground()).toBe(DOMAIN);
  });
});

describe("HTTP: built-in Google client picks direct or paste from the browser's address", () => {
  it("paste through a domain even when nginx doesn't forward Host; direct on localhost", async () => {
    const { db, close } = await createTestDb();
    try {
      const store = new IntegrationStore(db, SECRET);
      const app = createHttpApp({
        db,
        env: { APP_SECRET: SECRET, PUBLIC_URL: LOCAL },
        config: await RuntimeConfig.load(store, {}),
        store,
        google: { shared: { clientId: "shared.apps.googleusercontent.com", clientSecret: "GOCSPX-x" }, publicUrl: LOCAL, port: 8080 },
        log: pino({ level: "silent" }),
        now: () => NOW,
      });
      const link = await createLoginLink(db, LOCAL, NOW);
      const cookie = ((await app.request(link.replace(LOCAL, ""))).headers.get("set-cookie") ?? "").split(";")[0]!;
      const start = async (origin: string) =>
        (await (await app.request("/api/connectors/google/sign-in", { method: "POST", headers: { cookie, origin, "sec-fetch-site": "same-origin", host: "127.0.0.1:8080", "content-type": "application/json" }, body: "{}" })).json()) as {
          url: string;
          mode: string;
        };
      expect((await start(DOMAIN)).mode).toBe("paste");
      const local = await start(LOCAL);
      expect(local.mode).toBe("direct");
      expect(new URL(local.url).searchParams.get("redirect_uri")).toBe(`${LOCAL}/connectors/google/callback`);
    } finally {
      await close();
    }
  });
});
