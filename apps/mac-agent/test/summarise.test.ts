import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { readPhoneSessions } from "../src/screentime.ts";
import { domainOf, splitIntoSlots, summariseMac, summariseScreenTime } from "../src/summarise.ts";

const T = (hhmmss: string) => `2026-12-16T${hhmmss}Z`;
const ev = (ts: string, duration: number, data: Record<string, unknown>) => ({ timestamp: T(ts), duration, data });
const none = { apps: [], domains: [] };

describe("splitIntoSlots", () => {
  it("splits an event across 15-minute boundaries", () => {
    const parts = splitIntoSlots(Date.parse(T("10:10:00")), 20 * 60);
    expect(parts.map((p) => p.seconds)).toEqual([300, 900]);
  });
});

describe("summariseMac", () => {
  it("emits app totals, splits browser time by domain, and never sends titles or URLs", () => {
    const windows = [
      ev("10:00:00", 600, { app: "Cursor", title: "secret-plan.md — Cursor" }),
      ev("10:10:00", 300, { app: "Brave Browser", title: "My bank statement" }),
    ];
    const web = [
      ev("10:10:00", 200, { url: "https://github.com/acme/app/pull/1?token=abc", title: "PR" }),
      ev("10:13:20", 100, { url: "https://www.youtube.com/watch?v=x", title: "video" }),
    ];
    const blocks = summariseMac(windows, web, "MacBook", none);
    expect(blocks).toEqual([
      expect.objectContaining({ app: "Cursor", domain: null, seconds: 600 }),
      expect.objectContaining({ app: "Brave Browser", domain: "github.com", seconds: 200 }),
      expect.objectContaining({ app: "Brave Browser", domain: "www.youtube.com", seconds: 100 }),
    ]);
    const json = JSON.stringify(blocks);
    expect(json).not.toMatch(/secret-plan|bank statement|pull\/1|token=abc|watch\?v/);
  });

  it("drops incognito tabs to 'redacted' and applies the denylist", () => {
    const windows = [ev("11:00:00", 300, { app: "1Password" }), ev("11:05:00", 300, { app: "Safari" })];
    const web = [ev("11:05:00", 300, { url: "https://private.example/", incognito: true })];
    const blocks = summariseMac(windows, web, "Mac", { apps: ["1Password"], domains: [] });
    expect(blocks.map((b) => [b.app, b.domain])).toEqual([
      ["redacted", null],
      ["Safari", "redacted"],
    ]);
  });

  it("ignores non-web URLs", () => {
    expect(domainOf("chrome://settings")).toBeNull();
    expect(domainOf("https://Docs.Python.org/3/")).toBe("docs.python.org");
  });
});

describe("Screen Time", () => {
  it("reads iPhone sessions (not the Mac's own) from the screentime DB and slots them", () => {
    const dir = mkdtempSync(join(tmpdir(), "st-"));
    const path = join(dir, "screentime.db");
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE devices (device_id TEXT PRIMARY KEY, name TEXT, platform TEXT, source TEXT, first_seen_at TEXT, last_seen_at TEXT);
             CREATE TABLE screen_events (event_key TEXT PRIMARY KEY, device_id TEXT, started_at_utc TEXT, duration_s REAL, bundle_id TEXT, title TEXT, category TEXT, content_hash TEXT, first_seen_at TEXT, last_seen_at TEXT, updated_at TEXT);
             INSERT INTO devices VALUES ('ip1','iPhone','ios','biome','',''), ('mac:1','MacBook','mac','knowledgec','','');
             INSERT INTO screen_events VALUES ('a','ip1','2026-12-16T21:05:00Z',1200,'com.burbn.instagram','Instagram','Social','','','',''),
                                              ('b','mac:1','2026-12-16T21:05:00Z',600,'com.apple.Safari','Safari','','','','','');`);
    db.close();
    const { sessions } = readPhoneSessions(path, new Date("2026-12-16T00:00:00Z"));
    expect(sessions).toHaveLength(1);
    const blocks = summariseScreenTime(sessions, none);
    expect(blocks.map((b) => [b.start.slice(11, 16), b.seconds, b.source])).toEqual([
      ["21:00", 600, "ios"],
      ["21:15", 600, "ios"],
    ]);
  });
});
