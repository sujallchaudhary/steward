import { type DB, llmUsage, recordUsage, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAX_PAGE_CHARS, WebDataError, assertPublicUrl, createWebData } from "../src/integrations/webdata.ts";

let db: DB;
let close: () => Promise<void>;
const now = new Date("2026-12-19T06:30:00Z");
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(llmUsage);
});

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}
function fakeFetch(reply: (c: Call) => { status?: number; json: unknown }) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const c = { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
    calls.push(c);
    const r = reply(c);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const publicDns = async () => ["93.184.216.34"];

const make = (o: { exaKey?: string; fcKey?: string; base?: string; budget?: number; f: typeof fetch; resolve?: (h: string) => Promise<string[]> }) =>
  createWebData({
    db,
    dailyBudgetUsd: () => o.budget ?? 2,
    exa: () => ({ ...(o.exaKey && { apiKey: o.exaKey }) }),
    firecrawl: () => ({ ...(o.fcKey && { apiKey: o.fcKey }), baseUrl: o.base ?? "https://api.firecrawl.dev", pricePerPageUsd: 0.002 }),
    fetch: o.f,
    now: () => now,
    resolve: o.resolve ?? publicDns,
  });

const webSpend = async () => (await db.select().from(llmUsage).where(eq(llmUsage.route, "web"))).map((r) => [r.model, Number(r.costUsd)]);

describe("Exa search", () => {
  it("sends a compact search and records Exa's reported cost", async () => {
    const { f, calls } = fakeFetch(() => ({
      json: {
        results: [{ title: "Firecrawl v2 release", url: "https://example.com/a", publishedDate: "2026-12-01T00:00:00.000Z", highlights: [" New /search endpoint "] }],
        costDollars: { total: 0.008 },
      },
    }));
    const r = await make({ exaKey: "exa-test-key", f }).search("firecrawl latest release", { numResults: 3, includeDomains: ["example.com"], recentDays: 30 });
    expect(r).toEqual([{ title: "Firecrawl v2 release", url: "https://example.com/a", publishedDate: "2026-12-01", highlights: ["New /search endpoint"] }]);
    expect(calls[0]!.url).toBe("https://api.exa.ai/search");
    expect(calls[0]!.headers["x-api-key"]).toBe("exa-test-key");
    expect(calls[0]!.body).toMatchObject({
      query: "firecrawl latest release",
      type: "auto",
      numResults: 3,
      contents: { highlights: { maxCharacters: 900 } },
      includeDomains: ["example.com"],
      startPublishedDate: "2026-11-19T06:30:00.000Z",
    });
    expect(await webSpend()).toEqual([["exa", 0.008]]);
  });

  it("needs a key, respects the daily cap and explains vendor errors", async () => {
    const ok = fakeFetch(() => ({ json: { results: [] } }));
    await expect(make({ f: ok.f }).search("x")).rejects.toThrow(/Connectors → Exa/);
    await recordUsage(db, { route: "chat", model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 3, at: now });
    await expect(make({ exaKey: "k-12345678", f: ok.f }).search("x")).rejects.toThrow(/budget is used up/);
    expect(ok.calls).toHaveLength(0);
    await db.delete(llmUsage);
    await expect(make({ exaKey: "k-12345678", f: fakeFetch(() => ({ status: 401, json: { error: "bad key" } })).f }).search("x")).rejects.toThrow(/key was refused/);
    await expect(make({ exaKey: "k-12345678", f: fakeFetch(() => ({ status: 402, json: {} })).f }).search("x")).rejects.toThrow(/out of credits/);
  });
});

describe("Firecrawl read", () => {
  it("scrapes the main content as markdown, capped, and records the per-page estimate", async () => {
    const long = `# Title\n\n${"word ".repeat(4000)}`;
    const { f, calls } = fakeFetch(() => ({ json: { success: true, data: { markdown: long, metadata: { title: "A page", statusCode: 200 } } } }));
    const p = await make({ fcKey: "fc-test-key-1", f }).read("https://example.com/post");
    expect(calls[0]!.url).toBe("https://api.firecrawl.dev/v2/scrape");
    expect(calls[0]!.headers.authorization).toBe("Bearer fc-test-key-1");
    expect(calls[0]!.body).toMatchObject({ url: "https://example.com/post", formats: ["markdown"], onlyMainContent: true });
    expect(p).toMatchObject({ url: "https://example.com/post", title: "A page", truncated: true });
    expect(p.markdown.length).toBe(MAX_PAGE_CHARS);
    expect(await webSpend()).toEqual([["firecrawl", 0.002]]);
  });

  it("works keyless against a self-hosted server, and reports pages that failed", async () => {
    const { f, calls } = fakeFetch(() => ({ json: { success: true, data: { markdown: "", metadata: { statusCode: 404, error: "Not Found" } } } }));
    const w = make({ base: "http://firecrawl.lan:3002/", f });
    expect(w.available()).toEqual({ search: false, read: true });
    await expect(w.read("https://example.com/missing")).rejects.toThrow(/answered 404 \(Not Found\)/);
    expect(calls[0]!.url).toBe("http://firecrawl.lan:3002/v2/scrape");
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(make({ f }).available().read).toBe(false); // cloud without a key
  });

  it("never sends private or odd URLs to Firecrawl (a self-hosted one could reach the local network)", async () => {
    const { f, calls } = fakeFetch(() => ({ json: {} }));
    const w = make({ fcKey: "fc-test-key-1", f, resolve: async (h) => (h === "intranet.example.com" ? ["192.168.1.10"] : ["93.184.216.34"]) });
    for (const bad of ["file:///etc/passwd", "http://localhost:8080/", "http://10.0.0.5/", "http://[::1]/", "https://user:pw@example.com/", "http://example.com:8080/", "https://intranet.example.com/"]) {
      await expect(w.read(bad)).rejects.toThrow(WebDataError);
    }
    expect(calls).toHaveLength(0);
    await expect(assertPublicUrl("https://example.com/x", publicDns)).resolves.toBeInstanceOf(URL);
  });
});

describe("Firecrawl search (learning recommendations without Exa)", () => {
  it("searches the web source only, maps v2 results, and records the reported credits", async () => {
    const { f, calls } = fakeFetch(() => ({
      json: {
        success: true,
        data: { web: [{ title: " Rust traits ", url: "https://doc.rust-lang.org/book/ch10-02-traits.html", description: " Traits define shared behaviour " }, { title: "no url" }] },
        creditsUsed: 2,
      },
    }));
    const r = await make({ fcKey: "fc-test-key-1", f }).searchFirecrawl("rust traits tutorial", { numResults: 4 });
    expect(r).toEqual([{ title: "Rust traits", url: "https://doc.rust-lang.org/book/ch10-02-traits.html", highlights: ["Traits define shared behaviour"] }]);
    expect(calls[0]!.url).toBe("https://api.firecrawl.dev/v2/search");
    expect(calls[0]!.headers.authorization).toBe("Bearer fc-test-key-1");
    expect(calls[0]!.body).toMatchObject({ query: "rust traits tutorial", limit: 4, sources: ["web"] });
    expect(await webSpend()).toEqual([["firecrawl", 0.004]]);
  });

  it("accepts the older array shape from self-hosted servers, needs a key on the cloud, and respects the cap", async () => {
    const { f, calls } = fakeFetch(() => ({ json: { success: true, data: [{ url: "https://example.com/a", title: "A" }] } }));
    expect(await make({ base: "http://firecrawl.lan:3002", f }).searchFirecrawl("x")).toEqual([{ title: "A", url: "https://example.com/a", highlights: [] }]);
    expect(calls[0]!.url).toBe("http://firecrawl.lan:3002/v2/search");
    expect(await webSpend()).toEqual([["firecrawl", 0.004]]); // no creditsUsed: 2 credits per 10 results
    await expect(make({ f }).searchFirecrawl("x")).rejects.toThrow(/Connectors → Firecrawl/);
    await recordUsage(db, { route: "chat", model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 3, at: now });
    await expect(make({ fcKey: "fc-test-key-1", f }).searchFirecrawl("x")).rejects.toThrow(/budget is used up/);
    expect(calls).toHaveLength(1);
    await expect(make({ fcKey: "fc-test-key-1", budget: 10, f: fakeFetch(() => ({ status: 401, json: {} })).f }).searchFirecrawl("x")).rejects.toThrow(/Web search failed: the Firecrawl key was refused/);
  });
});
