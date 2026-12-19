/**
 * Steward's public address: where the owner's browser reaches it. Self-hosters put Steward behind
 * all kinds of things (localhost, a LAN address, Tailscale, their own nginx/Caddy/Traefik with a
 * domain), so the address is worked out per request instead of being configured:
 *
 *   explicit (PUBLIC_URL that isn't localhost, or Settings → General → Public address)
 *     ?? the origin of this request (requestOrigin)
 *     ?? the origin the owner last used (recorded from authenticated requests only)
 *     ?? PUBLIC_URL / http://localhost:8080
 *
 * Request-derived origins are only used in the owner's own (session-authenticated) flows, such as
 * OAuth redirects, which providers only honour for registered redirect URIs anyway. Responses that
 * anyone could trigger, and links sent through chat, use `forBackground()`, which never reads the
 * current request (no host-header poisoning).
 */
import type { IntegrationStore } from "./integrations/store.ts";

export const DEFAULT_PUBLIC_URL = "http://localhost:8080";

/** The parts of a request this module reads (Hono's `c.req` fits). */
export interface RequestLike {
  req: { header(name: string): string | undefined; url: string };
}

const HOST_RE = /^(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/i;

/** hostname[:port], no path, userinfo or anything else. */
export function validHost(raw: string | undefined): string | null {
  const h = (raw ?? "").trim();
  if (!h || h.length > 260) return null;
  const m = HOST_RE.exec(h);
  if (!m) return null;
  if (m[1] !== undefined && Number(m[1]) > 65535) return null;
  return h.toLowerCase();
}

/**
 * An http(s) origin (scheme://host[:port]) or null. A bare origin only: a path other than "/",
 * a query, a fragment or credentials make it invalid.
 */
export function parseOrigin(raw: string | undefined | null): string | null {
  const s = (raw ?? "").trim();
  if (!s || s === "null" || s.length > 300) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
  if (!validHost(u.host)) return null;
  return u.origin;
}

/** Same as parseOrigin, but a path is allowed and dropped (Referer, old PUBLIC_URL values with a trailing path). */
function originOf(raw: string | undefined | null): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.username || u.password) return null;
    return parseOrigin(u.origin);
  } catch {
    return null;
  }
}

const first = (v: string | undefined) => (v ?? "").split(",")[0]!.trim();

export type OriginSource = "origin" | "referer" | "forwarded" | "host";

/**
 * The origin the browser used for this request, and how it was found:
 *  1. `Origin` (set by the browser on fetch/POST; page script can't change it), unless the browser
 *     says the request came from another site (`Sec-Fetch-Site`).
 *  2. `Referer`, only when the browser says the request is same-origin (dashboard GETs).
 *  3. `X-Forwarded-Proto` / `X-Forwarded-Host` from a reverse proxy (first value of a list), falling
 *     back to `Host` and the request's own scheme for whichever is missing.
 * null when nothing valid is there.
 */
export function detectOrigin(c: RequestLike): { origin: string; source: OriginSource } | null {
  const h = (n: string) => c.req.header(n);
  const site = (h("sec-fetch-site") ?? "").trim().toLowerCase();
  if (!site || site === "same-origin") {
    const o = parseOrigin(h("origin"));
    if (o) return { origin: o, source: "origin" };
  }
  if (site === "same-origin") {
    const r = originOf(h("referer"));
    if (r) return { origin: r, source: "referer" };
  }
  let urlScheme = "http";
  try {
    urlScheme = new URL(c.req.url).protocol.replace(/:$/, "");
  } catch {
    /* keep http */
  }
  const fProto = first(h("x-forwarded-proto")).toLowerCase();
  const proto = fProto === "http" || fProto === "https" ? fProto : urlScheme === "https" ? "https" : "http";
  const fHost = validHost(first(h("x-forwarded-host")));
  const host = fHost ?? validHost(h("host"));
  if (!host) return null;
  const origin = parseOrigin(`${proto}://${host}`);
  return origin ? { origin, source: fHost || fProto ? "forwarded" : "host" } : null;
}

/** The origin the browser used for this request, or null. See `detectOrigin`. */
export const requestOrigin = (c: RequestLike): string | null => detectOrigin(c)?.origin ?? null;

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i;
/** Is this URL on this machine only (localhost, 127.x, [::1])? */
export function isLoopbackUrl(raw: string | undefined): boolean {
  try {
    return LOOPBACK.test(new URL(raw ?? "").hostname);
  } catch {
    return false;
  }
}

/** An env PUBLIC_URL as a base for links: trailing slash dropped (a path, if any, is kept as before). */
const normaliseBase = (raw: string) => raw.trim().replace(/\/+$/, "");

/** Where the explicit address came from, for the dashboard. */
export type ExplicitSource = "env" | "dashboard";

export interface PublicUrlOptions {
  /**
   * The explicit address: PUBLIC_URL (when it isn't a localhost address) or the dashboard override.
   * Read at use time. undefined/"" = detect.
   */
  explicit?: () => { url: string; source: ExplicitSource } | undefined;
  /** Last resort when nothing was detected yet: PUBLIC_URL even if it is localhost, else http://localhost:8080. */
  fallback?: string;
  /** Persists the last-used origin across restarts (omitted in tests: memory only). */
  store?: IntegrationStore;
  /** Minimum time between two writes of the last-used origin. */
  persistEveryMs?: number;
  now?: () => number;
  onError?: (err: unknown) => void;
}

const STORE_KEY = "public_url" as const;

export class PublicUrl {
  private seen: string | null = null;
  private seenAt: string | null = null;
  private lastWrite = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly o: PublicUrlOptions = {}) {}

  /** A PublicUrl with the last-used origin loaded from the store. */
  static async load(o: PublicUrlOptions): Promise<PublicUrl> {
    const p = new PublicUrl(o);
    const row = await o.store?.get(STORE_KEY).catch(() => null);
    const origin = parseOrigin(typeof row?.meta.origin === "string" ? row.meta.origin : null);
    if (origin) {
      p.seen = origin;
      p.seenAt = typeof row?.meta.at === "string" ? row.meta.at : null;
    }
    return p;
  }

  /** The explicit address (PUBLIC_URL that isn't localhost, or the dashboard override), or null. */
  explicit(): { url: string; source: ExplicitSource } | null {
    const e = this.o.explicit?.();
    if (!e?.url?.trim()) return null;
    return { url: normaliseBase(e.url), source: e.source };
  }

  private fallback(): string {
    return normaliseBase(this.o.fallback || DEFAULT_PUBLIC_URL);
  }

  /** The origin the owner's browser last used (authenticated requests only), or null. */
  lastSeen(): { origin: string; at: string | null } | null {
    return this.seen ? { origin: this.seen, at: this.seenAt } : null;
  }

  /** The address for links and redirects made while handling this (owner) request. */
  forRequest(c: RequestLike): string {
    return this.explicit()?.url ?? requestOrigin(c) ?? this.seen ?? this.fallback();
  }

  /** The address when there is no request: links sent through chat, the CLI, logs. */
  forBackground(): string {
    return this.explicit()?.url ?? this.seen ?? this.fallback();
  }

  /**
   * Should the session cookie be `Secure`? Yes when this request reached Steward over https as the
   * browser sees it (Origin, X-Forwarded-Proto or the request itself), or when it's for the explicit
   * https address and a proxy dropped the scheme.
   */
  secure(c: RequestLike): boolean {
    const d = detectOrigin(c);
    if (d?.origin.startsWith("https://")) return true;
    const e = this.explicit()?.url;
    if (!d || !e?.startsWith("https://")) return false;
    try {
      return new URL(d.origin).host === new URL(e).host;
    } catch {
      return false;
    }
  }

  /**
   * Record the origin of an AUTHENTICATED owner request (call only after the session checked out).
   * Only what the browser itself reported (Origin, same-origin Referer) counts, so a proxy that
   * rewrites Host can't make it flap. Writes are spaced out by `persistEveryMs`.
   */
  observe(c: RequestLike): Promise<void> {
    const d = detectOrigin(c);
    if (!d || (d.source !== "origin" && d.source !== "referer") || d.origin === this.seen) return this.writing;
    const now = this.o.now?.() ?? Date.now();
    this.seen = d.origin;
    this.seenAt = new Date(now).toISOString();
    const every = this.o.persistEveryMs ?? 30_000;
    if (now - this.lastWrite >= every) return this.persist(now);
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.persist(this.o.now?.() ?? Date.now());
      }, every - (now - this.lastWrite));
      this.timer.unref?.();
    }
    return this.writing;
  }

  /** Write any pending last-used origin now (tests, shutdown). */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      await this.persist(this.o.now?.() ?? Date.now());
    }
    await this.writing;
  }

  private persist(now: number): Promise<void> {
    this.lastWrite = now;
    const origin = this.seen;
    const at = this.seenAt;
    const store = this.o.store;
    if (!store || !origin) return this.writing;
    this.writing = this.writing
      .then(() => store.save(STORE_KEY, { meta: { origin, at }, status: "connected" }))
      .catch((err) => this.o.onError?.(err));
    return this.writing;
  }
}

/**
 * The explicit address from a PUBLIC_URL value alone (no dashboard): set and not localhost.
 * Installs used to write PUBLIC_URL=http://localhost:8080 for every local setup, so a localhost value
 * is only a fallback, never a lock: someone who later puts a domain in front still gets it detected.
 */
export function explicitFromEnv(raw: string | undefined): { url: string; source: ExplicitSource } | undefined {
  return raw?.trim() && !isLoopbackUrl(raw) ? { url: raw.trim(), source: "env" } : undefined;
}

/** The parts of RuntimeConfig the explicit address needs (config.ts imports this module, so no class import here). */
export interface ServerConfigLike {
  get(section: "server"): { publicUrl?: string };
  isEnvLocked(section: "server", key: "publicUrl"): boolean;
}

/**
 * The explicit address: the `server.publicUrl` setting (env PUBLIC_URL when it isn't localhost locks
 * it, see config.ts) when there's a runtime config, else PUBLIC_URL alone.
 */
export function explicitAddress(config: ServerConfigLike | undefined, envUrl: string | undefined): () => { url: string; source: ExplicitSource } | undefined {
  if (!config) return () => explicitFromEnv(envUrl);
  return () => {
    const url = config.get("server").publicUrl;
    // In the server both read the same environment; envUrl also covers a config loaded without it (tests, CLI).
    return url ? { url, source: config.isEnvLocked("server", "publicUrl") ? "env" : "dashboard" } : explicitFromEnv(envUrl);
  };
}
