import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DB } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RuntimeConfig } from "../src/config.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import {
  DEFAULT_UPDATE_REPO,
  type FetchLike,
  STATUS_FILE,
  UpdateChecker,
  type UpdatesView,
  compareSemver,
  fetchLatestRelease,
  installKind,
  isNewerRelease,
  parseAutoUpdateStatus,
  parseSemver,
  plainNotes,
  runningVersion,
  updateRepo,
} from "../src/updates.ts";

const SECRET = "s".repeat(40);
const URL = "https://steward.example.com";
const T0 = new Date("2026-12-20T09:00:00Z");

/** A GitHub "latest release" response. */
function release(tag: string, body = "Notes", extra: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ tag_name: tag, html_url: "https://evil.example/x", published_at: "2026-12-19T10:00:00Z", body, draft: false, prerelease: false, ...extra }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("semver", () => {
  it("parses tags and rejects everything else", () => {
    expect(parseSemver("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, pre: null });
    expect(parseSemver("0.3.0-rc.1")).toEqual({ major: 0, minor: 3, patch: 0, pre: "rc.1" });
    for (const bad of ["latest", "dev", "", "1.2", "v1.2.3.4", "01.2.3", "1.2.3+build", "abcdef0", null, undefined]) expect(parseSemver(bad)).toBeNull();
  });

  it("orders versions, pre-releases before their release", () => {
    const v = (s: string) => parseSemver(s)!;
    const order = ["0.1.9", "0.2.0-alpha", "0.2.0-alpha.1", "0.2.0-alpha.beta", "0.2.0-beta.2", "0.2.0-beta.11", "0.2.0-rc.1", "0.2.0", "0.2.1", "0.10.0", "1.0.0"];
    for (let i = 1; i < order.length; i++) expect(compareSemver(v(order[i - 1]!), v(order[i]!))).toBeLessThan(0);
    expect(compareSemver(v("v1.2.3"), v("1.2.3"))).toBe(0);
  });

  it("only a newer release counts; pre-releases and non-versions never do", () => {
    expect(isNewerRelease("0.3.0", "0.2.0")).toBe(true);
    expect(isNewerRelease("v0.2.1", "0.2.0")).toBe(true);
    expect(isNewerRelease("0.2.0", "0.2.0")).toBe(false);
    expect(isNewerRelease("0.1.0", "0.2.0")).toBe(false);
    expect(isNewerRelease("0.3.0-rc.1", "0.2.0")).toBe(false);
    expect(isNewerRelease("0.3.0", "0.3.0-rc.1")).toBe(true);
    expect(isNewerRelease("0.3.0", "dev")).toBe(false);
    expect(isNewerRelease(null, "0.2.0")).toBe(false);
  });

  it("knows the running version: baked into release images, otherwise the package version as dev", () => {
    expect(runningVersion({ STEWARD_BUILD_VERSION: "v0.3.0" }, "0.2.0")).toEqual({ version: "0.3.0", build: "release" });
    expect(runningVersion({ STEWARD_BUILD_VERSION: "dev" }, "0.2.0")).toEqual({ version: "0.2.0", build: "dev" });
    expect(runningVersion({}, "0.2.0")).toEqual({ version: "0.2.0", build: "dev" });
  });

  it("install kind and repo come from env, validated", () => {
    expect(installKind({ STEWARD_INSTALL: "installer" })).toBe("installer");
    expect(installKind({ STEWARD_INSTALL: "compose-source" })).toBe("compose-source");
    expect(installKind({ STEWARD_INSTALL: "weird" })).toBe("unknown");
    expect(updateRepo({})).toBe(DEFAULT_UPDATE_REPO);
    expect(updateRepo({ STEWARD_UPDATE_REPO: "someone/steward-fork" })).toBe("someone/steward-fork");
    expect(updateRepo({ STEWARD_UPDATE_REPO: "../../evil" })).toBe(DEFAULT_UPDATE_REPO);
    expect(updateRepo({ STEWARD_UPDATE_REPO: "a/b?x=1" })).toBe(DEFAULT_UPDATE_REPO);
  });
});

describe("release notes are plain text", () => {
  it("drops HTML, comments, control characters and link targets; caps the length", () => {
    const body = "## Added\r\n<!-- hidden -->\r\n- <script>alert(1)</script>Thing [docs](https://x.example) ![img](https://x.example/a.png)\u0007\u202e\n\n\n\nEnd";
    const out = plainNotes(body);
    expect(out).toBe("## Added\n\n- alert(1)Thing docs img\n\nEnd");
    expect(out).not.toMatch(/[<>]/);
    const long = plainNotes("word ".repeat(1000), 100);
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long.endsWith("…")).toBe(true);
    expect(plainNotes(42)).toBe("");
  });
});

describe("fetchLatestRelease", () => {
  it("asks the fixed GitHub URL and builds the release link itself", async () => {
    const urls: string[] = [];
    const f: FetchLike = async (u) => (urls.push(u), release("v0.3.0", "<b>Bold</b> notes"));
    const r = await fetchLatestRelease("sujallchaudhary/steward", f);
    expect(urls).toEqual(["https://api.github.com/repos/sujallchaudhary/steward/releases/latest"]);
    expect(r).toEqual({
      ok: true,
      release: { version: "0.3.0", tag: "v0.3.0", url: "https://github.com/sujallchaudhary/steward/releases/tag/v0.3.0", publishedAt: "2026-12-19T10:00:00.000Z", notes: "Bold notes" },
    });
  });

  it("maps failures quietly", async () => {
    expect(await fetchLatestRelease("a/b", async () => Promise.reject(new TypeError("fetch failed")))).toEqual({ ok: false, error: "offline" });
    expect(await fetchLatestRelease("a/b", async () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }))).toEqual({ ok: false, error: "rate-limited" });
    expect(await fetchLatestRelease("a/b", async () => new Response("{}", { status: 429 }))).toEqual({ ok: false, error: "rate-limited" });
    expect(await fetchLatestRelease("a/b", async () => new Response("{}", { status: 404 }))).toEqual({ ok: false, error: "no-releases" });
    expect(await fetchLatestRelease("a/b", async () => new Response("<html>", { status: 200 }))).toEqual({ ok: false, error: "bad-response" });
    expect(await fetchLatestRelease("a/b", async () => release("v0.4.0-rc.1"))).toEqual({ ok: false, error: "bad-response" });
    expect(await fetchLatestRelease("a/b", async () => release("nightly"))).toEqual({ ok: false, error: "bad-response" });
  });
});

describe("auto-update status file", () => {
  const full = {
    enabled: true,
    policy: "minor",
    scheduler: "systemd-user",
    at: "04:17",
    command: "/home/me/steward/steward",
    lastRun: "2026-12-20T04:17:03Z",
    lastResult: "updated",
    message: "Updated v0.2.0 → v0.2.1",
    from: "v0.2.0",
    to: "v0.2.1",
    backup: "backups/steward-20261220T041703Z.sql.gz",
  };

  it("parses what the helper writes", () => {
    expect(parseAutoUpdateStatus(JSON.stringify(full))).toEqual({ ...full, lastRun: "2026-12-20T04:17:03.000Z" });
  });

  it("tolerates junk: bad fields become null or defaults, bad files null", () => {
    const s = parseAutoUpdateStatus(JSON.stringify({ enabled: "yes", policy: "everything", lastResult: "hacked", lastRun: "soon", at: "4am", message: "<img src=x onerror=alert(1)>hi\nthere" }));
    expect(s).toMatchObject({ enabled: false, policy: "minor", lastResult: null, lastRun: null, at: null, message: "hi there", scheduler: null });
    expect(parseAutoUpdateStatus("not json")).toBeNull();
    expect(parseAutoUpdateStatus("[1,2]")).toBeNull();
    expect(parseAutoUpdateStatus(" ".repeat(20_000))).toBeNull();
  });
});

describe("UpdateChecker and /api/updates", () => {
  let db: DB;
  let close: () => Promise<void>;
  let store: IntegrationStore;
  let stateDir: string;
  let now = T0;
  let respond: FetchLike;
  let calls = 0;
  let checks: "on" | "off" = "on";
  let app: ReturnType<typeof createHttpApp>;
  let cookie: string;
  const env: Record<string, string | undefined> = { STEWARD_BUILD_VERSION: "v0.2.0", STEWARD_INSTALL: "installer" };
  const fetchMock: FetchLike = (u, i) => (calls++, respond(u, i));
  let checker: UpdateChecker;

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    store = new IntegrationStore(db, SECRET);
    stateDir = await mkdtemp(join(tmpdir(), "steward-state-"));
    env.STEWARD_HOST_STATE_DIR = stateDir;
    checker = new UpdateChecker({ store, enabled: () => checks === "on", env, packageVersion: "0.2.0", fetch: fetchMock, now: () => now });
    app = createHttpApp({
      db,
      env: { APP_SECRET: SECRET, PUBLIC_URL: URL },
      config: await RuntimeConfig.load(store, {}),
      store,
      google: { clientId: "", clientSecret: "", publicUrl: URL },
      log: pino({ level: "silent" }),
      updates: checker,
      now: () => now,
    });
    const link = await createLoginLink(db, URL, T0);
    cookie = ((await app.request(link.replace(URL, ""))).headers.get("set-cookie") ?? "").split(";")[0]!;
  });
  afterAll(async () => {
    await close();
    await rm(stateDir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await store.remove("updates");
    await rm(join(stateDir, STATUS_FILE), { force: true });
    now = T0;
    calls = 0;
    checks = "on";
    respond = async () => release("v0.3.0", "New things");
  });

  const view = async () => (await (await app.request("/api/updates", { headers: { cookie } })).json()) as UpdatesView;

  it("needs a session", async () => {
    expect((await app.request("/api/updates")).status).toBe(401);
  });

  it("before any check: current version only", async () => {
    expect(await view()).toEqual({
      current: "0.2.0",
      build: "release",
      latest: null,
      available: false,
      url: null,
      notes: "",
      publishedAt: null,
      checkedAt: null,
      error: null,
      checks: "on",
      autoUpdate: null,
      how: "installer",
    });
  });

  it("a newer release shows as available", async () => {
    const res = await app.request("/api/updates/check", { method: "POST", headers: { cookie } });
    expect(res.status).toBe(200);
    const v = (await res.json()) as UpdatesView;
    expect(v).toMatchObject({ current: "0.2.0", latest: "0.3.0", available: true, url: "https://github.com/sujallchaudhary/steward/releases/tag/v0.3.0", notes: "New things", checkedAt: T0.toISOString(), error: null });
  });

  it("the same version is not an update", async () => {
    respond = async () => release("v0.2.0");
    await checker.check();
    expect(await view()).toMatchObject({ latest: "0.2.0", available: false });
  });

  it("offline or rate-limited keeps the last answer and records the error", async () => {
    await checker.check();
    now = new Date(T0.getTime() + 21 * 3_600_000);
    respond = async () => Promise.reject(new TypeError("fetch failed"));
    expect(await checker.maybeCheck()).toBe("checked");
    expect(await view()).toMatchObject({ latest: "0.3.0", available: true, checkedAt: T0.toISOString(), error: "offline" });
    now = new Date(now.getTime() + 21 * 3_600_000);
    respond = async () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    await checker.maybeCheck();
    expect((await view()).error).toBe("rate-limited");
  });

  it("checks at most about once a day in the background, and once a minute on demand", async () => {
    expect(await checker.maybeCheck()).toBe("checked");
    now = new Date(T0.getTime() + 6 * 3_600_000);
    expect(await checker.maybeCheck()).toBe("fresh");
    await checker.check();
    expect(calls).toBe(2);
    now = new Date(now.getTime() + 10_000);
    await checker.check();
    expect(calls).toBe(2);
  });

  it("turned off: no calls at all, and Check now is refused", async () => {
    checks = "off";
    expect(await checker.maybeCheck()).toBe("off");
    expect((await app.request("/api/updates/check", { method: "POST", headers: { cookie } })).status).toBe(409);
    expect(calls).toBe(0);
    expect((await view()).checks).toBe("off");
  });

  it("shows the host's auto-update status from the mounted state file", async () => {
    await writeFile(join(stateDir, STATUS_FILE), JSON.stringify({ enabled: true, policy: "patch", scheduler: "cron", at: "03:41", command: "/srv/steward/steward", lastRun: "2026-12-20T03:41:00Z", lastResult: "rolled-back", message: "v0.3.1 didn't become healthy; back on v0.3.0" }));
    expect((await view()).autoUpdate).toMatchObject({ enabled: true, policy: "patch", scheduler: "cron", lastResult: "rolled-back", command: "/srv/steward/steward" });
    await writeFile(join(stateDir, STATUS_FILE), "{garbled");
    expect((await view()).autoUpdate).toBeNull();
  });
});
