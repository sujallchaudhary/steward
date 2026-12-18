/**
 * Fetching user-supplied URLs safely (SSRF guardrail) and extracting link metadata.
 *
 * - only http/https on ports 80/443; IP-literal hosts must be public
 * - every DNS answer is checked at connect time (blocks private/loopback/link-local/metadata
 *   addresses, and DNS rebinding), and every redirect hop is re-validated (max 4)
 * - 10 s timeout, 2 MB cap, text/html or application/pdf only
 * Page text is external content: callers must treat it as untrusted data.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { Agent, fetch } from "undici";

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

export class BlockedUrlError extends Error {}

function ipv4Private(ip: string): boolean {
  const p = ip.split(".").map(Number);
  const [a, b] = [p[0] ?? 0, p[1] ?? 0];
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && p[2] === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return ipv4Private(ip);
  if (v === 6) {
    const x = ip.toLowerCase();
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return ipv4Private(mapped[1]!);
    return x === "::" || x === "::1" || x.startsWith("fc") || x.startsWith("fd") || /^fe[89ab]/.test(x) || x.startsWith("64:ff9b:");
  }
  return true; // not an IP: be safe
}

export function assertSafeUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new BlockedUrlError("not a valid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new BlockedUrlError("only http(s) links");
  if (u.username || u.password) throw new BlockedUrlError("URLs with credentials are not fetched");
  if (u.port && u.port !== "80" && u.port !== "443") throw new BlockedUrlError("non-standard port");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isPrivateAddress(host)) throw new BlockedUrlError("private address");
  if (/^(localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i.test(host)) throw new BlockedUrlError("internal host");
  return u;
}

/** DNS lookup that refuses to connect to private addresses (also defeats DNS rebinding). */
function safeLookup(
  hostname: string,
  options: { all?: boolean } & Record<string, unknown>,
  cb: (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void,
) {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return cb(err);
    const list = addresses as LookupAddress[];
    if (!list.length || list.some((a) => isPrivateAddress(a.address))) {
      return cb(Object.assign(new Error(`blocked: ${hostname} resolves to a private address`), { code: "EBLOCKED" }));
    }
    if (options.all) cb(null, list);
    else cb(null, list[0]!.address, list[0]!.family);
  });
}

const dispatcher = new Agent({ connect: { lookup: safeLookup as never }, headersTimeout: TIMEOUT_MS, bodyTimeout: TIMEOUT_MS });

/**
 * fetch() that only connects to public addresses (checked per DNS answer at connect time, so DNS
 * rebinding can't reach the local network). For clients that bring their own HTTP flow (the MCP
 * client transport); it doesn't check ports, redirects or sizes: callers validate the URL first.
 */
const publicDispatcher = new Agent({ connect: { lookup: safeLookup as never } });
export const publicOnlyFetch = (url: string | URL, init?: RequestInit): Promise<Response> =>
  fetch(url, { ...(init as object), dispatcher: publicDispatcher } as never) as unknown as Promise<Response>;

export interface Fetched {
  url: string;
  contentType: string;
  body: string;
}

export async function safeFetch(raw: string, opts: { accept?: RegExp } = {}): Promise<Fetched> {
  let url = assertSafeUrl(raw);
  const accept = opts.accept ?? /^(text\/html|application\/xhtml\+xml|application\/pdf|application\/json)/i;
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(url, {
      dispatcher,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "user-agent": "Mozilla/5.0 (compatible; StewardBot/1.0; personal read-later)", accept: "text/html,application/json;q=0.9,*/*;q=0.5" },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) throw new Error("redirect without location");
      url = assertSafeUrl(new URL(loc, url).toString());
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (!accept.test(contentType)) {
      await res.body?.cancel();
      return { url: url.toString(), contentType, body: "" };
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_BYTES) {
      await res.body?.cancel();
      return { url: url.toString(), contentType, body: "" };
    }
    const reader = res.body!.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
    return { url: url.toString(), contentType, body: contentType.includes("pdf") ? "" : Buffer.concat(chunks).toString("utf8") };
  }
  throw new Error("too many redirects");
}

// ---------- Metadata ----------
export interface LinkMeta {
  url: string;
  title: string;
  siteName: string | null;
  author: string | null;
  description: string | null;
  type: "video" | "article" | "course" | "book" | "paper" | "project" | "podcast" | "other";
  estMin: number | null;
}

const host = (u: string) => new URL(u).hostname.replace(/^www\./, "");

export function inferType(url: string, contentType = "", ogType?: string | null): LinkMeta["type"] {
  const h = host(url);
  const path = new URL(url).pathname;
  if (/(^|\.)(youtube\.com|youtu\.be|vimeo\.com)$/.test(h) || ogType?.startsWith("video")) return "video";
  if (/pdf/i.test(contentType) || /\.pdf$/i.test(path) || /(^|\.)(arxiv\.org|acm\.org|ieee\.org|semanticscholar\.org|openreview\.net)$/.test(h)) return "paper";
  if (/(^|\.)(coursera\.org|udemy\.com|edx\.org|frontendmasters\.com|egghead\.io|pluralsight\.com|khanacademy\.org)$/.test(h)) return "course";
  if (/(^|\.)(github\.com|gitlab\.com|exercism\.org|codecrafters\.io)$/.test(h)) return "project";
  if (/(^|\.)(podcasts\.apple\.com|overcast\.fm|pca\.st)$/.test(h) || (/spotify\.com$/.test(h) && path.startsWith("/episode"))) return "podcast";
  if (/(^|\.)(goodreads\.com|books\.google\.com|oreilly\.com)$/.test(h) || ogType === "book") return "book";
  return "article";
}

export function extractMeta(html: string, url: string, contentType = "text/html"): LinkMeta {
  const { document } = parseHTML(html);
  const meta = (sel: string) => document.querySelector(sel)?.getAttribute("content")?.trim() || null;
  const title =
    meta('meta[property="og:title"]') ?? meta('meta[name="twitter:title"]') ?? document.querySelector("title")?.textContent?.trim() ?? host(url);
  const ogType = meta('meta[property="og:type"]');
  let estMin: number | null = null;
  try {
    const article = new Readability(document as never, { charThreshold: 300 }).parse();
    const words = article?.textContent?.trim().split(/\s+/).length ?? 0;
    if (words > 150) estMin = Math.max(1, Math.round(words / 230));
  } catch {}
  return {
    url,
    title: title.replace(/\s+/g, " ").slice(0, 300),
    siteName: meta('meta[property="og:site_name"]') ?? host(url),
    author: meta('meta[name="author"]') ?? meta('meta[property="article:author"]'),
    description: (meta('meta[property="og:description"]') ?? meta('meta[name="description"]'))?.slice(0, 500) ?? null,
    type: inferType(url, contentType, ogType),
    estMin,
  };
}

/** ISO 8601 duration (PT1H2M10S) → minutes. */
export function isoDurationMinutes(d: string | null | undefined): number | null {
  const m = d?.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return null;
  const [, days, h, min, s] = m.map((x) => Number(x ?? 0));
  return Math.max(1, Math.round((days ?? 0) * 1440 + (h ?? 0) * 60 + (min ?? 0) + (s ?? 0) / 60));
}
