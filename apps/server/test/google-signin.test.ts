import { createHash } from "node:crypto";
import { type DB, learningItems, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RuntimeConfig } from "../src/config.ts";
import { connectorList, createHttpApp, createLoginLink } from "../src/http.ts";
import {
  GoogleSignIns,
  PastedUrlError,
  SIGN_IN_TTL_MS,
  loopbackRedirect,
  parsePastedCallback,
  pkcePair,
  selectGoogleClient,
  sharedGoogleClient,
  tokenMatchesClient,
} from "../src/integrations/google-client.ts";
import {
  type GoogleConfig,
  type TokenExchange,
  beginGoogleSignIn,
  completeGoogleAuth,
  googleTokenMatches,
  syncCalendarNow,
  syncGoogleCalendar,
} from "../src/integrations/google.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { PlaylistLinkError, fetchPlaylistFeed, parsePlaylistFeed, playlistFeedUrl, playlistIdFrom } from "../src/integrations/youtube-feed.ts";
import { syncLearnLater } from "../src/learn-later.ts";

const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-20T05:00:00Z");
const T = NOW.getTime();
const SHARED = { clientId: "shared-123.apps.googleusercontent.com", clientSecret: "GOCSPX-shared" };
const OWN = { clientId: "own-456.apps.googleusercontent.com", clientSecret: "own-secret" };
const PUBLIC = "https://steward.example.com";
const sharedOnly: GoogleConfig = { shared: SHARED, publicUrl: PUBLIC, port: 8080 };
const ownOnly: GoogleConfig = { ...OWN, publicUrl: PUBLIC, port: 8080 };

let db: DB;
let close: () => Promise<void>;
let store: IntegrationStore;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  store = new IntegrationStore(db, SECRET);
});
afterAll(() => close());

const fakeExchange =
  (calls: unknown[] = []): TokenExchange =>
  async (sel, req) => {
    calls.push({ clientId: sel.clientId, ...req });
    return { refreshToken: "1//refresh", accessToken: "ya29.x", scope: "openid email https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/youtube.readonly", email: "me@example.com" };
  };

describe("PKCE and sign-in state", () => {
  it("makes an RFC 7636 verifier and its S256 challenge", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(pkcePair().verifier).not.toBe(verifier);
  });

  it("states are random, single use and expire after 15 minutes", () => {
    const s = new GoogleSignIns();
    const base = { kind: "shared" as const, clientId: SHARED.clientId, redirectUri: "http://127.0.0.1:8080/connectors/google/callback", write: false };
    const a = s.start(base, T);
    const b = s.start(base, T);
    expect(a.state).not.toBe(b.state);
    expect(a.state.length).toBeGreaterThanOrEqual(32);
    expect(s.has(a.state, T)).toBe(true);
    expect(s.take(a.state, T)?.state).toBe(a.state);
    expect(s.take(a.state, T)).toBeNull(); // used
    expect(s.take(b.state, T + SIGN_IN_TTL_MS + 1)).toBeNull(); // expired
    expect(s.take("forged", T)).toBeNull();
  });

  it("uses the dashboard's own loopback address when it runs on this machine, else 127.0.0.1 on Steward's port", () => {
    expect(loopbackRedirect("localhost:3000", 8080)).toEqual({ redirectUri: "http://localhost:3000/connectors/google/callback", direct: true });
    expect(loopbackRedirect("127.0.0.1:8080", 8080)).toEqual({ redirectUri: "http://127.0.0.1:8080/connectors/google/callback", direct: true });
    expect(loopbackRedirect("steward.example.com", 8080)).toEqual({ redirectUri: "http://127.0.0.1:8080/connectors/google/callback", direct: false });
    expect(loopbackRedirect("localhost.evil.com", 9000).direct).toBe(false);
    expect(loopbackRedirect(undefined, 9000).redirectUri).toBe("http://127.0.0.1:9000/connectors/google/callback");
  });

  it("the shared client signs in with PKCE and a loopback redirect", () => {
    const s = new GoogleSignIns();
    const r = beginGoogleSignIn(sharedOnly, s, { requestHost: "steward.example.com", nowMs: T });
    expect(r.mode).toBe("paste");
    const url = new URL(r.url);
    expect(url.hostname).toBe("accounts.google.com");
    expect(url.searchParams.get("client_id")).toBe(SHARED.clientId);
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:8080/connectors/google/callback");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("scope")).not.toContain("calendar.events");
    const pending = s.take(url.searchParams.get("state")!, T)!;
    expect(createHash("sha256").update(pending.verifier!).digest("base64url")).toBe(url.searchParams.get("code_challenge"));

    const direct = beginGoogleSignIn(sharedOnly, s, { requestHost: "localhost:8080", write: true, nowMs: T });
    expect(direct.mode).toBe("direct");
    expect(new URL(direct.url).searchParams.get("scope")).toContain("calendar.events"); // incremental consent for time-blocking
    expect(new URL(direct.url).searchParams.get("include_granted_scopes")).toBe("true");
  });

  it("the user's own client keeps the web redirect to PUBLIC_URL", () => {
    const s = new GoogleSignIns();
    const r = beginGoogleSignIn({ ...ownOnly, shared: SHARED }, s, { requestHost: "localhost:8080", nowMs: T });
    expect(r.mode).toBe("redirect");
    const url = new URL(r.url);
    expect(url.searchParams.get("client_id")).toBe(OWN.clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(`${PUBLIC}/connectors/google/callback`);
    expect(url.searchParams.get("code_challenge")).toBeNull();
  });
});

describe("pasted address", () => {
  const started = (host = "steward.example.com") => {
    const s = new GoogleSignIns();
    const r = beginGoogleSignIn(sharedOnly, s, { requestHost: host, nowMs: T });
    return { s, state: new URL(r.url).searchParams.get("state")! };
  };
  const cb = (state: string, extra = "&code=4/0Abc") => `http://127.0.0.1:8080/connectors/google/callback?state=${state}${extra}&scope=email`;

  it("accepts the loopback address with a live state, once", () => {
    const { s, state } = started();
    const r = parsePastedCallback(`  ${cb(state)}  `, s, T);
    expect(r.code).toBe("4/0Abc");
    expect(r.pending.kind).toBe("shared");
    expect(r.pending.verifier).toBeTruthy();
    expect(() => parsePastedCallback(cb(state), s, T)).toThrow(/expired or was already used/);
  });

  it("rejects other hosts, schemes and paths without using up the state", () => {
    const { s, state } = started();
    expect(() => parsePastedCallback(cb(state).replace("127.0.0.1", "evil.example.com"), s, T)).toThrow(PastedUrlError);
    expect(() => parsePastedCallback(cb(state).replace("http:", "https:"), s, T)).toThrow(/127\.0\.0\.1/);
    expect(() => parsePastedCallback(cb(state).replace("/connectors/google/callback", "/other"), s, T)).toThrow(/return page/);
    expect(() => parsePastedCallback("not a url", s, T)).toThrow(/isn't a web address/);
    expect(parsePastedCallback(cb(state), s, T).code).toBe("4/0Abc"); // still usable
  });

  it("rejects an unknown or expired state, a different port, a cancelled sign-in and a missing code", () => {
    const a = started();
    expect(() => parsePastedCallback(cb("forged"), a.s, T)).toThrow(/expired/);
    expect(() => parsePastedCallback(cb(a.state), a.s, T + SIGN_IN_TTL_MS + 1)).toThrow(/expired/);
    const b = started();
    expect(() => parsePastedCallback(cb(b.state).replace(":8080", ":9999"), b.s, T)).toThrow(/doesn't match/);
    const c = started();
    expect(() => parsePastedCallback(`http://127.0.0.1:8080/connectors/google/callback?state=${c.state}&error=access_denied`, c.s, T)).toThrow(/cancelled/);
    const d = started();
    expect(() => parsePastedCallback(cb(d.state, ""), d.s, T)).toThrow(/no sign-in code/);
  });
});

describe("which client", () => {
  it("own client wins, then the shared one, else none", () => {
    expect(selectGoogleClient(OWN, SHARED)?.kind).toBe("own");
    expect(selectGoogleClient({}, SHARED)).toEqual({ kind: "shared", ...SHARED });
    expect(selectGoogleClient({ clientId: OWN.clientId }, SHARED)?.kind).toBe("shared"); // half an own client doesn't count
    expect(selectGoogleClient({}, null)).toBeNull();
  });

  it("the shared client comes from the build/env; the source constants are empty", () => {
    expect(sharedGoogleClient({})).toBeNull();
    expect(sharedGoogleClient({ STEWARD_GOOGLE_SHARED_CLIENT_ID: SHARED.clientId, STEWARD_GOOGLE_SHARED_CLIENT_SECRET: SHARED.clientSecret })).toEqual(SHARED);
    expect(sharedGoogleClient({ STEWARD_GOOGLE_SHARED_CLIENT_ID: SHARED.clientId })).toBeNull();
  });

  it("env vars lock the own client, and it wins over the shared one", async () => {
    const cfg = await RuntimeConfig.load(store, { GOOGLE_CLIENT_ID: OWN.clientId, GOOGLE_CLIENT_SECRET: OWN.clientSecret });
    expect(cfg.isEnvLocked("google", "clientId")).toBe(true);
    expect(selectGoogleClient(cfg.get("google"), SHARED)?.clientId).toBe(OWN.clientId);
    await expect(cfg.update("google", { clientId: null })).rejects.toThrow(/GOOGLE_CLIENT_ID/);
  });

  it("a token is only good with the client that issued it", () => {
    const own = selectGoogleClient(OWN, null);
    const shared = selectGoogleClient({}, SHARED);
    expect(tokenMatchesClient(undefined, own)).toBe(true); // saved before tracking: came from an own client
    expect(tokenMatchesClient(undefined, shared)).toBe(false);
    expect(tokenMatchesClient({ kind: "shared", clientId: SHARED.clientId }, shared)).toBe(true);
    expect(tokenMatchesClient({ kind: "shared", clientId: "other" }, shared)).toBe(false);
    expect(tokenMatchesClient({ kind: "own", clientId: OWN.clientId }, shared)).toBe(false);
    expect(tokenMatchesClient({ kind: "own", clientId: OWN.clientId }, null)).toBe(false);
  });
});

describe("finishing a sign-in", () => {
  beforeEach(() => store.remove("google"));

  it("exchanges the code with the verifier and remembers the client", async () => {
    const s = new GoogleSignIns();
    const r = beginGoogleSignIn(sharedOnly, s, { requestHost: "steward.example.com", nowMs: T });
    const { pending, code } = parsePastedCallback(`http://127.0.0.1:8080/connectors/google/callback?state=${new URL(r.url).searchParams.get("state")}&code=4/xyz`, s, T);
    const calls: Array<Record<string, unknown>> = [];
    expect(await completeGoogleAuth(sharedOnly, store, code, pending, fakeExchange(calls), NOW)).toEqual({ email: "me@example.com" });
    expect(calls[0]).toMatchObject({ clientId: SHARED.clientId, code: "4/xyz", codeVerifier: pending.verifier, redirectUri: "http://127.0.0.1:8080/connectors/google/callback" });
    const g = await store.get<{ refresh_token: string }>("google");
    expect(g?.credentials?.refresh_token).toBe("1//refresh");
    expect(g?.meta.client).toEqual({ kind: "shared", clientId: SHARED.clientId });
    expect(g?.status).toBe("connected");
    expect(googleTokenMatches(sharedOnly, g)).toBe(true);
  });

  it("refuses when the client changed between start and finish", async () => {
    const s = new GoogleSignIns();
    const p = s.start({ kind: "shared", clientId: SHARED.clientId, redirectUri: "http://127.0.0.1:8080/connectors/google/callback", verifier: "v", write: false }, T);
    await expect(completeGoogleAuth(ownOnly, store, "code", p, fakeExchange(), NOW)).rejects.toThrow(/client changed/);
  });

  it("switching clients asks to reconnect (no Google call)", async () => {
    const p = { kind: "shared" as const, clientId: SHARED.clientId, redirectUri: "http://127.0.0.1:8080/connectors/google/callback", verifier: "v" };
    await completeGoogleAuth(sharedOnly, store, "code", p, fakeExchange(), NOW);
    const switched: GoogleConfig = { ...sharedOnly, ...OWN }; // the user added their own client
    const list = await connectorList({ db, env: { APP_SECRET: SECRET, PUBLIC_URL: PUBLIC }, store, google: switched }, NOW);
    expect(list.find((c) => c.id === "google")).toMatchObject({ status: "needs_reconnect", detail: expect.stringMatching(/different Google client/) });
    expect(await syncCalendarNow(switched, store, db, NOW)).toMatchObject({ ok: false, reason: expect.stringMatching(/reconnecting/) });
    expect(await syncGoogleCalendar(switched, store, db, NOW)).toBe(0); // marks it, never reaches Google
    expect((await store.get("google"))?.status).toBe("needs_reconnect");
  });

  it("keeps working for a token saved before clients were tracked (own client)", async () => {
    await store.save("google", { credentials: { refresh_token: "old" }, status: "connected", meta: { scopes: [] } });
    expect(googleTokenMatches(ownOnly, await store.get("google"))).toBe(true);
    expect(googleTokenMatches(sharedOnly, await store.get("google"))).toBe(false);
  });
});

describe("connector cards", () => {
  beforeEach(() => store.remove("google"));
  const list = (google: GoogleConfig) => connectorList({ db, env: { APP_SECRET: SECRET, PUBLIC_URL: PUBLIC }, store, google }, NOW);

  it("with the shared client, Google is just Sign in with Google", async () => {
    const g = (await list(sharedOnly)).find((c) => c.id === "google")!;
    expect(g.status).toBe("disconnected");
    expect(g.meta).toMatchObject({ clientKind: "shared", sharedAvailable: true });
    const none = (await list({ publicUrl: PUBLIC })).find((c) => c.id === "google")!;
    expect(none.status).toBe("unavailable");
  });

  it("YouTube is never 'Not configured': a playlist link works without any Google client", async () => {
    const plain = (await list({ publicUrl: PUBLIC })).find((c) => c.id === "youtube")!;
    expect(plain.status).toBe("disconnected");
    expect(plain.detail).toMatch(/public or unlisted/);
    const linked = (await list({ publicUrl: PUBLIC, learnLaterPlaylist: "https://www.youtube.com/playlist?list=PLabcdefghijklmnop" })).find((c) => c.id === "youtube")!;
    expect(linked.status).toBe("connected");
    expect(linked.meta).toMatchObject({ playlistId: "PLabcdefghijklmnop" });
    const bad = (await list({ publicUrl: PUBLIC, learnLaterPlaylist: "WL" })).find((c) => c.id === "youtube")!;
    expect(bad.status).toBe("needs_setup");
  });
});

describe("HTTP routes", () => {
  let app: ReturnType<typeof createHttpApp>;
  let cookie: string;
  beforeAll(async () => {
    app = createHttpApp({
      db,
      env: { APP_SECRET: SECRET, PUBLIC_URL: PUBLIC },
      config: await RuntimeConfig.load(new IntegrationStore(db, SECRET), {}),
      store,
      google: sharedOnly,
      log: pino({ level: "silent" }),
      now: () => NOW,
    });
    const link = await createLoginLink(db, PUBLIC, NOW);
    const res = await app.request(link.replace(PUBLIC, ""));
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  });
  const post = (path: string, body: unknown, host = "steward.example.com") =>
    app.request(path, { method: "POST", headers: { cookie, host, "content-type": "application/json" }, body: JSON.stringify(body) });

  it("starts a paste sign-in from a remote dashboard and a direct one on this machine", async () => {
    const remote = (await (await post("/api/connectors/google/sign-in", {})).json()) as { url: string; mode: string };
    expect(remote.mode).toBe("paste");
    expect(new URL(remote.url).searchParams.get("redirect_uri")).toBe("http://127.0.0.1:8080/connectors/google/callback");
    const local = (await (await post("/api/connectors/google/sign-in", { write: true }, "localhost:8080")).json()) as { url: string; mode: string };
    expect(local.mode).toBe("direct");
    expect(new URL(local.url).searchParams.get("redirect_uri")).toBe("http://localhost:8080/connectors/google/callback");
  });

  it("refuses bad pasted addresses", async () => {
    const r = (await (await post("/api/connectors/google/sign-in", {})).json()) as { url: string };
    const state = new URL(r.url).searchParams.get("state")!;
    const evil = await post("/api/connectors/google/finish", { url: `http://evil.example.com/connectors/google/callback?state=${state}&code=x` });
    expect(evil.status).toBe(400);
    const forged = await post("/api/connectors/google/finish", { url: "http://127.0.0.1:8080/connectors/google/callback?state=forged&code=x" });
    expect(forged.status).toBe(400);
    expect(((await forged.json()) as { error: string }).error).toMatch(/expired/);
    const noSession = await app.request("/api/connectors/google/finish", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(noSession.status).toBe(401);
  });

  it("the callback without a session shows how to paste, and doesn't use up the state", async () => {
    const r = (await (await post("/api/connectors/google/sign-in", {})).json()) as { url: string };
    const state = new URL(r.url).searchParams.get("state")!;
    const page = await app.request(`/connectors/google/callback?state=${state}&code=x`);
    expect(page.status).toBe(401);
    expect(await page.text()).toMatch(/Paste the address/);
    expect((await app.request("/connectors/google/callback?state=forged&code=x")).status).toBe(401);
    const forged = await app.request("/connectors/google/callback?state=forged&code=x", { headers: { cookie } });
    expect(forged.status).toBe(400);
  });
});

// ---------- YouTube without sign-in ----------
const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <link rel="self" href="http://www.youtube.com/feeds/videos.xml?playlist_id=PLabcdefghijklmnop"/>
 <id>yt:playlist:PLabcdefghijklmnop</id>
 <yt:playlistId>PLabcdefghijklmnop</yt:playlistId>
 <title>Learn Later</title>
 <author><name>Me</name><uri>https://www.youtube.com/channel/UCxyz</uri></author>
 <entry>
  <id>yt:video:dQw4w9WgXcQ</id>
  <yt:videoId>dQw4w9WgXcQ</yt:videoId>
  <yt:channelId>UCabc</yt:channelId>
  <title>Rust &amp; WebAssembly in 20 minutes</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=dQw4w9WgXcQ"/>
  <author><name>Ferris Talks</name><uri>https://www.youtube.com/channel/UCabc</uri></author>
  <published>2026-12-01T10:00:00+00:00</published>
 </entry>
 <entry>
  <id>yt:video:abc123xyz00</id>
  <yt:videoId>abc123xyz00</yt:videoId>
  <title>Postgres internals</title>
  <author><name>DB Club</name></author>
 </entry>
 <entry><id>yt:video:bad</id><yt:videoId>bad</yt:videoId><title>Broken</title></entry>
</feed>`;

describe("playlist links", () => {
  it("finds the playlist id in links and bare ids", () => {
    expect(playlistIdFrom("https://www.youtube.com/playlist?list=PLabcdefghijklmnop")).toBe("PLabcdefghijklmnop");
    expect(playlistIdFrom("https://youtube.com/watch?v=dQw4w9WgXcQ&list=PLabcdefghijklmnop&index=2")).toBe("PLabcdefghijklmnop");
    expect(playlistIdFrom("https://m.youtube.com/playlist?list=PLabcdefghijklmnop")).toBe("PLabcdefghijklmnop");
    expect(playlistIdFrom("youtube.com/playlist?list=PLabcdefghijklmnop")).toBe("PLabcdefghijklmnop");
    expect(playlistIdFrom("https://youtu.be/dQw4w9WgXcQ?list=PLabcdefghijklmnop")).toBe("PLabcdefghijklmnop");
    expect(playlistIdFrom("  PLabcdefghijklmnop ")).toBe("PLabcdefghijklmnop");
  });

  it("rejects other hosts, private lists, mixes and junk", () => {
    expect(() => playlistIdFrom("https://evil.example.com/playlist?list=PLabcdefghijklmnop")).toThrow(PlaylistLinkError);
    expect(() => playlistIdFrom("https://www.youtube.com.evil.com/playlist?list=PLabcdefghijklmnop")).toThrow(/youtube\.com/);
    expect(() => playlistIdFrom("https://www.youtube.com/playlist?list=WL")).toThrow(/private/);
    expect(() => playlistIdFrom("LL")).toThrow(/private/);
    expect(() => playlistIdFrom("RDdQw4w9WgXcQ")).toThrow(/playlist id/);
    expect(() => playlistIdFrom("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toThrow(/no playlist/);
    expect(() => playlistIdFrom("PL../../etc")).toThrow(PlaylistLinkError);
  });

  it("the feed URL is fixed; only the validated id varies", () => {
    expect(playlistFeedUrl("PLabcdefghijklmnop")).toBe("https://www.youtube.com/feeds/videos.xml?playlist_id=PLabcdefghijklmnop");
    expect(() => playlistFeedUrl("PL&x=1")).toThrow();
  });

  it("parses the playlist feed (titles, channels; skips bad ids)", () => {
    const f = parsePlaylistFeed(FEED);
    expect(f.videos).toEqual([
      { id: "dQw4w9WgXcQ", title: "Rust & WebAssembly in 20 minutes", channel: "Ferris Talks" },
      { id: "abc123xyz00", title: "Postgres internals", channel: "DB Club" },
    ]);
  });

  it("fetches through the safe fetcher with the fixed URL and explains a 404", async () => {
    const urls: string[] = [];
    const ok = (async (u: string) => {
      urls.push(u);
      return { url: u, contentType: "text/xml", body: FEED };
    }) as unknown as Parameters<typeof fetchPlaylistFeed>[1];
    expect((await fetchPlaylistFeed("PLabcdefghijklmnop", ok)).map((v) => v.id)).toEqual(["dQw4w9WgXcQ", "abc123xyz00"]);
    expect(urls).toEqual(["https://www.youtube.com/feeds/videos.xml?playlist_id=PLabcdefghijklmnop"]);
    const missing = (async () => {
      throw new Error("HTTP 404");
    }) as unknown as Parameters<typeof fetchPlaylistFeed>[1];
    await expect(fetchPlaylistFeed("PLabcdefghijklmnop", missing)).rejects.toThrow(/Unlisted or Public/);
  });
});

describe("Learn Later sync from a playlist link", () => {
  beforeEach(async () => {
    await store.remove("google");
    await db.delete(learningItems);
  });

  it("adds new videos with feed titles (length unknown), once, max 20 per run", async () => {
    const google: GoogleConfig = { publicUrl: PUBLIC, learnLaterPlaylist: "https://www.youtube.com/playlist?list=PLabcdefghijklmnop" };
    const videos = Array.from({ length: 25 }, (_, i) => ({ id: `vid${String(i).padStart(8, "0")}`, title: `Talk ${i}`, channel: "Chan" }));
    const asked: string[][] = [];
    const deps = { db, google, store, feed: async () => videos, videos: async (ids: string[]) => (asked.push(ids), []) };
    expect(await syncLearnLater(deps)).toBe(20);
    expect(asked[0]).toHaveLength(20);
    const rows = await db.select().from(learningItems);
    expect(rows).toHaveLength(20);
    const first = rows.find((r) => r.title === "Talk 0")!;
    expect(first).toMatchObject({ source: "youtube", estMin: null });
    expect(await syncLearnLater(deps)).toBe(5); // the rest next run
    expect(await syncLearnLater(deps)).toBe(0);
  });

  it("uses lengths from the signed-in API when available", async () => {
    const google: GoogleConfig = { publicUrl: PUBLIC, learnLaterPlaylist: "PLabcdefghijklmnop" };
    const deps = {
      db,
      google,
      store,
      feed: async () => parsePlaylistFeed(FEED).videos,
      videos: async () => [{ id: "dQw4w9WgXcQ", title: "Rust & Wasm (API title)", channel: "Ferris Talks", minutes: 21, description: null }],
    };
    expect(await syncLearnLater(deps)).toBe(2);
    const rows = await db.select().from(learningItems);
    expect(rows.find((r) => r.url?.includes("dQw4w9WgXcQ"))).toMatchObject({ title: "Rust & Wasm (API title)", estMin: 21 });
    expect(rows.find((r) => r.url?.includes("abc123xyz00"))).toMatchObject({ title: "Postgres internals", estMin: null });
  });

  it("does nothing with neither a link nor a signed-in account", async () => {
    let fetched = false;
    expect(await syncLearnLater({ db, google: { publicUrl: PUBLIC }, store, feed: async () => ((fetched = true), []) })).toBe(0);
    expect(fetched).toBe(false);
  });
});
