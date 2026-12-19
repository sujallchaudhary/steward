/**
 * Web data for the chat tools (brain/src/tools-web.ts): Exa for search, Firecrawl for reading a page.
 * Learning recommendations (brain/src/learning.ts recommendNext) search through Exa, else Firecrawl search.
 * Keys come from the dashboard (Connectors → Exa / Firecrawl; env EXA_API_KEY / FIRECRAWL_API_KEY lock
 * them). Every call checks the daily cap first and records its cost afterwards (route "web"), like voice
 * notes. Results are page text from the internet: the tools wrap it with untrusted() before the model
 * sees it. We only talk to the two vendors' fixed APIs here; the page itself is fetched by Firecrawl,
 * after a public-address check (a self-hosted Firecrawl could otherwise be pointed at the local network).
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { type DB, getProfile, localDate, localToDate, recordUsage, spendSince } from "@steward/core";
import { BlockedUrlError, assertSafeUrl, isPrivateAddress } from "./web.ts";

export class WebDataError extends Error {}

const TIMEOUT_MS = 45_000;
const EXA_URL = "https://api.exa.ai/search";
/** Text kept per page for the model (~3k tokens). */
export const MAX_PAGE_CHARS = 12_000;

export interface WebSearchResult {
  title: string;
  url: string;
  publishedDate?: string;
  highlights: string[];
}
export interface WebPage {
  url: string;
  title?: string;
  markdown: string;
  truncated: boolean;
}

export interface WebDataDeps {
  db: DB;
  dailyBudgetUsd: () => number;
  exa: () => { apiKey?: string };
  firecrawl: () => { apiKey?: string; baseUrl: string; pricePerPageUsd: number };
  fetch?: typeof fetch;
  now?: () => Date;
  /** DNS lookup (tests); defaults to the system resolver. */
  resolve?: (host: string) => Promise<string[]>;
}

/** http(s), no credentials, standard port, and every address the host resolves to is public. */
export async function assertPublicUrl(raw: string, resolve: (host: string) => Promise<string[]> = defaultResolve): Promise<URL> {
  let u: URL;
  try {
    u = assertSafeUrl(raw);
  } catch (err) {
    throw new WebDataError(`I can't read that link: ${err instanceof BlockedUrlError ? err.message : "not a valid URL"}.`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!isIP(host)) {
    let addrs: string[];
    try {
      addrs = await resolve(host);
    } catch {
      throw new WebDataError(`I can't read that link: ${host} doesn't resolve.`);
    }
    if (!addrs.length || addrs.some(isPrivateAddress)) throw new WebDataError("I can't read that link: it points to a private network address.");
  }
  return u;
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address);

async function checkBudget(deps: WebDataDeps, now: Date) {
  const tz = (await getProfile(deps.db)).timezone;
  if ((await spendSince(deps.db, localToDate(localDate(now, tz), "00:00", tz))) >= deps.dailyBudgetUsd()) {
    throw new WebDataError("Today's AI budget is used up, so web lookups are paused until tomorrow (Settings → AI spending limits).");
  }
}

const record = (db: DB, model: string, costUsd: number, route = "web") =>
  recordUsage(db, { route, model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd });

/** A readable error for the user from a vendor's HTTP status. */
function vendorError(vendor: string, status: number, body: string, what: "search" | "page read" = vendor === "Exa" ? "search" : "page read"): WebDataError {
  const why =
    status === 401 || status === 403
      ? `the ${vendor} key was refused; check it under Connectors → ${vendor}`
      : status === 402
        ? `the ${vendor} account is out of credits`
        : status === 429
          ? `${vendor} is rate-limiting us; try again in a minute`
          : `${vendor} returned ${status}${body ? `: ${body.slice(0, 160)}` : ""}`;
  return new WebDataError(`Web ${what} failed: ${why}.`);
}

export function createWebData(deps: WebDataDeps) {
  const f = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  return {
    /** `search` is Exa (chat's web_search); `read` is Firecrawl, which can also search for learning recommendations. */
    available: () => ({ search: Boolean(deps.exa().apiKey), read: Boolean(deps.firecrawl().apiKey) || !isFirecrawlCloud(deps.firecrawl().baseUrl) }),

    /** Exa search: up to `numResults` pages with short highlights (no full text, to keep tokens low). */
    async search(query: string, opts: { numResults?: number; includeDomains?: string[]; recentDays?: number; route?: string } = {}): Promise<WebSearchResult[]> {
      const key = deps.exa().apiKey;
      if (!key) throw new WebDataError("Web search isn't connected. Add an Exa API key in the dashboard: Connectors → Exa.");
      const at = now();
      await checkBudget(deps, at);
      const body = {
        query,
        type: "auto",
        numResults: Math.min(Math.max(opts.numResults ?? 5, 1), 10),
        contents: { highlights: { maxCharacters: 900 } },
        ...(opts.includeDomains?.length && { includeDomains: opts.includeDomains.slice(0, 20) }),
        ...(opts.recentDays && { startPublishedDate: new Date(at.getTime() - opts.recentDays * 86_400_000).toISOString() }),
      };
      let res: Response;
      try {
        res = await f(EXA_URL, {
          method: "POST",
          headers: { "x-api-key": key, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        throw new WebDataError(`Web search failed: ${err instanceof Error ? err.message : String(err)}.`);
      }
      const text = await res.text();
      if (!res.ok) throw vendorError("Exa", res.status, text);
      const json = JSON.parse(text) as {
        results?: Array<{ title?: string | null; url: string; publishedDate?: string | null; highlights?: string[] | null }>;
        costDollars?: { total?: number };
      };
      // Exa reports an estimated cost per request; fall back to its list price (auto search + highlights).
      // Background lookups (meeting prep) pass their own route so they count against the background allowance.
      await record(deps.db, "exa", json.costDollars?.total ?? 0.007 + 0.001 * (json.results?.length ?? 0), opts.route);
      return (json.results ?? []).map((r) => ({
        title: r.title?.trim() || r.url,
        url: r.url,
        ...(r.publishedDate && { publishedDate: r.publishedDate.slice(0, 10) }),
        highlights: (r.highlights ?? []).map((h) => h.trim()).filter(Boolean),
      }));
    },

    /**
     * Firecrawl search (the second choice for learning recommendations when Exa isn't connected):
     * titles, links and the result snippet, no page content. Same budget check and cost recording.
     */
    async searchFirecrawl(query: string, opts: { numResults?: number; route?: string } = {}): Promise<WebSearchResult[]> {
      const cfg = deps.firecrawl();
      if (!cfg.apiKey && isFirecrawlCloud(cfg.baseUrl)) {
        throw new WebDataError("Firecrawl isn't connected. Add a Firecrawl API key in the dashboard: Connectors → Firecrawl.");
      }
      await checkBudget(deps, now());
      const limit = Math.min(Math.max(opts.numResults ?? 5, 1), 10);
      let res: Response;
      try {
        res = await f(`${cfg.baseUrl.replace(/\/+$/, "")}/v2/search`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(cfg.apiKey && { authorization: `Bearer ${cfg.apiKey}` }) },
          body: JSON.stringify({ query, limit, sources: ["web"], timeout: 30_000 }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        throw new WebDataError(`Web search failed: ${err instanceof Error ? err.message : String(err)}.`);
      }
      const text = await res.text();
      if (!res.ok) throw vendorError("Firecrawl", res.status, text, "search");
      type Hit = { title?: string | null; url?: string | null; description?: string | null };
      const json = JSON.parse(text) as { success?: boolean; error?: string; data?: { web?: Hit[] } | Hit[]; creditsUsed?: number };
      if (json.success === false) throw new WebDataError(`Web search failed: ${json.error ?? "Firecrawl returned no results"}.`);
      // v2 answers { data: { web: [...] } }; older servers (self-hosted v1) answer { data: [...] }.
      const hits = (Array.isArray(json.data) ? json.data : (json.data?.web ?? [])).filter((h): h is Hit & { url: string } => typeof h?.url === "string" && h.url.length > 0);
      // Firecrawl bills search at 2 credits per 10 results; it reports creditsUsed when it can.
      await record(deps.db, "firecrawl", (json.creditsUsed ?? 2 * Math.max(1, Math.ceil(hits.length / 10))) * cfg.pricePerPageUsd, opts.route);
      return hits.slice(0, limit).map((h) => ({
        title: h.title?.trim() || h.url,
        url: h.url,
        highlights: h.description?.trim() ? [h.description.trim()] : [],
      }));
    },

    /** Firecrawl scrape: the page's main content as markdown, capped at MAX_PAGE_CHARS. */
    async read(url: string): Promise<WebPage> {
      const cfg = deps.firecrawl();
      if (!cfg.apiKey && isFirecrawlCloud(cfg.baseUrl)) {
        throw new WebDataError("Reading links isn't connected. Add a Firecrawl API key in the dashboard: Connectors → Firecrawl.");
      }
      const target = await assertPublicUrl(url, deps.resolve);
      const at = now();
      await checkBudget(deps, at);
      let res: Response;
      try {
        res = await f(`${cfg.baseUrl.replace(/\/+$/, "")}/v2/scrape`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(cfg.apiKey && { authorization: `Bearer ${cfg.apiKey}` }) },
          body: JSON.stringify({ url: target.toString(), formats: ["markdown"], onlyMainContent: true, timeout: 30_000 }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        throw new WebDataError(`Reading the page failed: ${err instanceof Error ? err.message : String(err)}.`);
      }
      const text = await res.text();
      if (!res.ok) throw vendorError("Firecrawl", res.status, text);
      const json = JSON.parse(text) as { success?: boolean; error?: string; data?: { markdown?: string; metadata?: { title?: string; statusCode?: number; error?: string } } };
      await record(deps.db, "firecrawl", cfg.pricePerPageUsd);
      if (json.success === false || !json.data) throw new WebDataError(`Reading the page failed: ${json.error ?? "no content returned"}.`);
      const status = json.data.metadata?.statusCode;
      if (status && status >= 400) throw new WebDataError(`That page answered ${status}${json.data.metadata?.error ? ` (${json.data.metadata.error})` : ""}.`);
      const md = (json.data.markdown ?? "").trim();
      if (!md) throw new WebDataError("That page had no readable text (it may need a login or be mostly images).");
      return {
        url: target.toString(),
        ...(json.data.metadata?.title && { title: json.data.metadata.title }),
        markdown: md.slice(0, MAX_PAGE_CHARS),
        truncated: md.length > MAX_PAGE_CHARS,
      };
    },
  };
}
export type WebData = ReturnType<typeof createWebData>;

export const isFirecrawlCloud = (baseUrl: string) => /^https:\/\/api\.firecrawl\.dev\/?$/.test(baseUrl.trim());
