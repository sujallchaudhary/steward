/**
 * Update checks ("Update available" in the dashboard) and the host's auto-update status.
 *
 * Releases: the maintainer pushes a tag vX.Y.Z → release.yml publishes ghcr.io/<owner>/steward:vX.Y.Z
 * and a GitHub Release. Here, a background job asks GitHub's fixed "latest release" endpoint at most
 * about once a day (the only call Steward makes to GitHub; config `updates.check` turns it off) and
 * stores the answer. Release notes come from the internet: they're trimmed, cleaned to plain text,
 * shown as text only, and never reach a prompt.
 *
 * The container can't update itself (it has no Docker socket, by design). Installer installs update
 * from the host: `steward auto-update` (install.sh) runs daily, and writes a small status file into
 * ~/steward/state, which compose mounts read-only at STEWARD_HOST_STATE_DIR so the dashboard can
 * show the last run.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Hono } from "hono";
import { z } from "zod";
import type { IntegrationStore } from "./integrations/store.ts";

export const DEFAULT_UPDATE_REPO = "sujallchaudhary/steward";
export const NOTES_MAX = 1500;
/** Background checks: at most one per this interval (the job wakes more often). */
export const CHECK_EVERY_MS = 20 * 3_600_000;
/** "Check now" is ignored within this long of the previous attempt (GitHub allows 60 calls/hour). */
export const MANUAL_MIN_GAP_MS = 60_000;
export const STATUS_FILE = "update-status.json";
const STORE_KEY = "updates" as const;

// ---------- Versions ----------

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  /** Pre-release suffix ("rc.1"), or null for a release. */
  pre: string | null;
}

const SEMVER = /^v?(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-([0-9A-Za-z.-]{1,40}))?$/;

/** "v1.2.3" or "1.2.3-rc.1" → parts; anything else (latest, dev, a sha) → null. */
export function parseSemver(s: string | null | undefined): Semver | null {
  const m = SEMVER.exec((s ?? "").trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? null };
}

function comparePre(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (nx !== null) return -1;
    else if (ny !== null) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Semver precedence: <0 if a is older than b. A pre-release sorts before its release. */
export function compareSemver(a: Semver, b: Semver): number {
  for (const k of ["major", "minor", "patch"] as const) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1;
  if (b.pre === null) return -1;
  return comparePre(a.pre, b.pre);
}

/** Is `latest` a release (never a pre-release) newer than `current`? False when either isn't a version. */
export function isNewerRelease(latest: string | null | undefined, current: string | null | undefined): boolean {
  const l = parseSemver(latest);
  const c = parseSemver(current);
  if (!l || !c || l.pre !== null) return false;
  return compareSemver(l, c) > 0;
}

export const formatVersion = (v: Semver) => `${v.major}.${v.minor}.${v.patch}${v.pre ? `-${v.pre}` : ""}`;

/**
 * What this server runs. Release images carry STEWARD_BUILD_VERSION (Dockerfile build arg from the tag);
 * anything else (a source checkout, a local or main-branch image) is "dev" and reports the package version.
 */
export function runningVersion(env: Record<string, string | undefined>, packageVersion: string): { version: string; build: "release" | "dev" } {
  const baked = parseSemver(env.STEWARD_BUILD_VERSION);
  if (baked) return { version: formatVersion(baked), build: "release" };
  const pkg = parseSemver(packageVersion);
  return { version: pkg ? formatVersion(pkg) : "dev", build: "dev" };
}

export type InstallKind = "installer" | "compose-source" | "unknown";

/** Set by the compose file that started us: the installer's, or the source checkout's (infra/). */
export function installKind(env: Record<string, string | undefined>): InstallKind {
  const v = env.STEWARD_INSTALL;
  return v === "installer" || v === "compose-source" ? v : "unknown";
}

/** owner/repo for update checks. STEWARD_UPDATE_REPO lets a fork point at its own releases. */
export function updateRepo(env: Record<string, string | undefined>): string {
  const v = env.STEWARD_UPDATE_REPO?.trim();
  return v && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(v) ? v : DEFAULT_UPDATE_REPO;
}

// ---------- Release notes (untrusted text from the internet) ----------

/**
 * Release notes as short plain text: HTML comments and tags removed, control characters dropped,
 * markdown images and links reduced to their text, blank runs collapsed, capped at `max` characters.
 * The dashboard renders the result as text (never HTML), and it is never sent to a model.
 */
export function plainNotes(body: unknown, max = NOTES_MAX): string {
  if (typeof body !== "string") return "";
  let s = body.slice(0, 20_000).replace(/\r\n?/g, "\n");
  s = s.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  s = s.replace(/<\/?[A-Za-z][^>]*>/g, "");
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "");
  s = s
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (s.length > max) s = `${s.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
  return s;
}

// ---------- GitHub ----------

export type CheckError = "offline" | "rate-limited" | "no-releases" | "bad-response";

export interface LatestRelease {
  /** Version without the "v" (e.g. 0.3.0). */
  version: string;
  tag: string;
  /** Built from the repo and tag, never taken from the response. */
  url: string;
  publishedAt: string | null;
  notes: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** GET https://api.github.com/repos/<repo>/releases/latest (no token). Never throws. */
export async function fetchLatestRelease(repo: string, fetchImpl: FetchLike = fetch, timeoutMs = 15_000): Promise<{ ok: true; release: LatestRelease } | { ok: false; error: CheckError }> {
  let res: Response;
  try {
    res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "steward-update-check", "x-github-api-version": "2022-11-28" },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, error: "offline" };
  }
  if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) return { ok: false, error: "rate-limited" };
  if (res.status === 404) return { ok: false, error: "no-releases" };
  if (!res.ok) return { ok: false, error: res.status === 403 ? "rate-limited" : "bad-response" };
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const tag = typeof data?.tag_name === "string" ? data.tag_name.trim() : "";
  const v = parseSemver(tag);
  // /releases/latest never returns drafts or pre-releases; check anyway.
  if (!data || !v || v.pre !== null || data.draft === true || data.prerelease === true) return { ok: false, error: "bad-response" };
  const published = typeof data.published_at === "string" && !Number.isNaN(Date.parse(data.published_at)) ? new Date(data.published_at).toISOString() : null;
  return {
    ok: true,
    release: { version: formatVersion(v), tag, url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`, publishedAt: published, notes: plainNotes(data.body) },
  };
}

// ---------- Host auto-update status (written by `steward auto-update`) ----------

export const AUTO_UPDATE_RESULTS = ["updated", "up-to-date", "skipped", "failed", "rolled-back", "rollback-failed", "check-failed"] as const;
export type AutoUpdateResult = (typeof AUTO_UPDATE_RESULTS)[number];

export interface AutoUpdateStatus {
  enabled: boolean;
  policy: "patch" | "minor" | "all";
  /** How the daily run is scheduled on the host: systemd-system | systemd-user | cron | none. */
  scheduler: string | null;
  /** Local time of day it runs (HH:MM on the host). */
  at: string | null;
  /** The helper's path on the host, for the "update now" command. */
  command: string | null;
  lastRun: string | null;
  lastResult: AutoUpdateResult | null;
  message: string | null;
  from: string | null;
  to: string | null;
  /** Backup taken before the last update (path on the host). */
  backup: string | null;
}

const text = (max: number) =>
  z
    .string()
    .transform((s) => plainNotes(s, max).replace(/\n+/g, " "))
    .nullish()
    .transform((s) => s || null);

const statusSchema = z.object({
  enabled: z.boolean().catch(false),
  policy: z.enum(["patch", "minor", "all"]).catch("minor"),
  scheduler: text(40),
  at: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .nullish()
    .catch(null)
    .transform((s) => s ?? null),
  command: text(300),
  lastRun: z
    .string()
    .nullish()
    .catch(null)
    .transform((s) => (s && !Number.isNaN(Date.parse(s)) ? new Date(s).toISOString() : null)),
  lastResult: z
    .enum(AUTO_UPDATE_RESULTS)
    .nullish()
    .catch(null)
    .transform((s) => s ?? null),
  message: text(300),
  from: text(40),
  to: text(40),
  backup: text(300),
});

/** Parse the status file's JSON. Anything unexpected becomes null (fields) or null (the whole file). */
export function parseAutoUpdateStatus(raw: string): AutoUpdateStatus | null {
  if (raw.length > 16_384) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const parsed = statusSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** The host's status file, if this install has one (installer installs mount ./state read-only). */
export async function readAutoUpdateStatus(dir: string | undefined): Promise<AutoUpdateStatus | null> {
  if (!dir) return null;
  const raw = await readFile(join(dir, STATUS_FILE), "utf8").catch(() => null);
  return raw === null ? null : parseAutoUpdateStatus(raw);
}

// ---------- The checker ----------

interface Stored {
  latest: LatestRelease | null;
  /** Last successful check. */
  checkedAt: string | null;
  /** Last attempt, successful or not. */
  attemptedAt: string | null;
  error: CheckError | null;
}

const EMPTY: Stored = { latest: null, checkedAt: null, attemptedAt: null, error: null };

export interface UpdatesView {
  current: string;
  build: "release" | "dev";
  latest: string | null;
  available: boolean;
  url: string | null;
  notes: string;
  publishedAt: string | null;
  checkedAt: string | null;
  error: CheckError | null;
  /** Background checks on/off (config `updates.check`). */
  checks: "on" | "off";
  autoUpdate: AutoUpdateStatus | null;
  how: InstallKind;
}

export interface UpdateCheckerDeps {
  store: Pick<IntegrationStore, "get" | "save">;
  /** Read live: config `updates.check`. */
  enabled: () => boolean;
  env: Record<string, string | undefined>;
  packageVersion: string;
  fetch?: FetchLike;
  now?: () => Date;
  log?: { info(obj: object, msg: string): void; debug(obj: object, msg: string): void };
}

export class UpdateChecker {
  constructor(private deps: UpdateCheckerDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  async stored(): Promise<Stored> {
    const row = await this.deps.store.get(STORE_KEY).catch(() => null);
    const s = row?.meta?.check as Partial<Stored> | undefined;
    return { ...EMPTY, ...(s ?? {}) };
  }

  /** Ask GitHub now (unless checks are off, or the last attempt was under a minute ago). Never throws. */
  async check(): Promise<Stored> {
    const prev = await this.stored();
    if (!this.deps.enabled()) return prev;
    const now = this.now();
    if (prev.attemptedAt && now.getTime() - Date.parse(prev.attemptedAt) < MANUAL_MIN_GAP_MS) return prev;
    const repo = updateRepo(this.deps.env);
    const r = await fetchLatestRelease(repo, this.deps.fetch);
    const next: Stored = r.ok
      ? { latest: r.release, checkedAt: now.toISOString(), attemptedAt: now.toISOString(), error: null }
      : { ...prev, attemptedAt: now.toISOString(), error: r.error };
    await this.deps.store.save(STORE_KEY, { meta: { check: next }, status: "ok" });
    if (r.ok) this.deps.log?.info({ latest: r.release.version, current: this.current().version }, "update check");
    else this.deps.log?.debug({ error: r.error }, "update check failed");
    return next;
  }

  /** The background job: checks when the last attempt is older than CHECK_EVERY_MS. */
  async maybeCheck(): Promise<"checked" | "fresh" | "off"> {
    if (!this.deps.enabled()) return "off";
    const prev = await this.stored();
    if (prev.attemptedAt && this.now().getTime() - Date.parse(prev.attemptedAt) < CHECK_EVERY_MS) return "fresh";
    await this.check();
    return "checked";
  }

  enabled(): boolean {
    return this.deps.enabled();
  }

  current() {
    return runningVersion(this.deps.env, this.deps.packageVersion);
  }

  async view(): Promise<UpdatesView> {
    const s = await this.stored();
    const cur = this.current();
    const latest = s.latest?.version ?? null;
    return {
      current: cur.version,
      build: cur.build,
      latest,
      available: isNewerRelease(latest, cur.version),
      url: s.latest?.url ?? null,
      notes: s.latest?.notes ?? "",
      publishedAt: s.latest?.publishedAt ?? null,
      checkedAt: s.checkedAt,
      error: s.error,
      checks: this.deps.enabled() ? "on" : "off",
      autoUpdate: await readAutoUpdateStatus(this.deps.env.STEWARD_HOST_STATE_DIR),
      how: installKind(this.deps.env),
    };
  }
}

/** GET /updates and POST /updates/check, on the authenticated /api app. */
export function mountUpdateRoutes(api: Hono, deps: { updates: UpdateChecker }) {
  api.get("/updates", async (c) => c.json(await deps.updates.view()));
  api.post("/updates/check", async (c) => {
    if (!deps.updates.enabled()) return c.json({ error: "Update checks are off (Settings → Updates)." }, 409);
    await deps.updates.check();
    return c.json(await deps.updates.view());
  });
}
