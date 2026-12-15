import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DB,
  SEED_RULES,
  activitySummary,
  authenticateDevice,
  categorize,
  compileRules,
  createDevice,
  ingestBlocks,
  phoneSessions,
  recentUnplannedLeisure,
  recordDeviceEvent,
  revokeDevice,
  setCategory,
  setMode,
  uncategorizedItems,
  updateProfile,
  wakeTime,
} from "../src/index.ts";
import { activityBlocks } from "../src/db/schema.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const TZ = "Asia/Kolkata";
const at = (hhmm: string) => new Date(`2026-12-16T${hhmm}:00+05:30`);
const slot = (hhmm: string, seconds: number, app: string, domain: string | null = null, source: "mac" | "ios" = "mac") => ({
  start: at(hhmm).toISOString(),
  end: new Date(at(hhmm).getTime() + 15 * 60_000).toISOString(),
  seconds,
  source,
  device: source === "mac" ? "MacBook" : "iPhone",
  app,
  domain,
});

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: TZ });
});
afterAll(() => close());

describe("categorize", () => {
  const rules = compileRules(SEED_RULES);
  it("prefers the domain over the browser app", () => {
    expect(categorize(rules, { app: "Brave Browser", domain: "github.com" })).toBe("deep_work");
    expect(categorize(rules, { app: "Brave Browser", domain: "www.youtube.com" })).toBe("entertainment");
    expect(categorize(rules, { app: "Brave Browser", domain: "docs.python.org" })).toBe("deep_work");
  });
  it("knows iPhone bundle ids and app names", () => {
    expect(categorize(rules, { app: "com.burbn.instagram" })).toBe("social_media");
    expect(categorize(rules, { app: "Instagram" })).toBe("social_media");
    expect(categorize(rules, { app: "Cursor" })).toBe("deep_work");
    expect(categorize(rules, { app: "SomeRandomApp" })).toBeNull();
    expect(categorize(rules, { app: "redacted" })).toBe("private");
  });
  it("user corrections beat seeds", () => {
    const r = compileRules([...SEED_RULES, { field: "domain", pattern: "^www\\.youtube\\.com$", category: "learning", origin: "user_correction" }]);
    expect(categorize(r, { app: "Brave Browser", domain: "www.youtube.com" })).toBe("learning");
  });
});

describe("ingest + summary", () => {
  it("ingests idempotently and categorises", async () => {
    await ingestBlocks(db, [slot("09:00", 800, "Cursor"), slot("09:15", 600, "Brave Browser", "github.com")]);
    await ingestBlocks(db, [slot("09:00", 900, "Cursor")]); // re-sent slot updates in place
    const rows = await db.select().from(activityBlocks);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.app === "Cursor")?.seconds).toBe(900);
  });

  it("tracks unknown apps, then learns from a correction without clobbering domain blocks", async () => {
    await ingestBlocks(db, [slot("10:00", 300, "Brave Browser"), slot("10:15", 600, "Granola")]);
    const unknown = await uncategorizedItems(db, at("00:00"));
    expect(unknown.map((u) => u.app)).toEqual(expect.arrayContaining(["Granola", "Brave Browser"]));
    expect(await setCategory(db, { field: "app", value: "Granola" }, "meetings")).toBe(1);
    await setCategory(db, { field: "app", value: "Brave Browser" }, "other");
    const gh = (await db.select().from(activityBlocks)).find((r) => r.domain === "github.com");
    expect(gh?.category).toBe("deep_work"); // domain block untouched
    // An LLM label never overrides the user's.
    expect(await setCategory(db, { field: "app", value: "Granola" }, "other", "llm")).toBe(0);
  });

  it("summarises the day: categories, coverage, untracked gaps, intentional vs unplanned leisure", async () => {
    // Evening: 30 min YouTube during a declared break, 30 min Instagram on the phone without one.
    await setMode(db, "break", { until: at("20:30") }, at("20:00"));
    await ingestBlocks(db, [
      slot("20:00", 900, "Brave Browser", "www.youtube.com"),
      slot("20:15", 900, "Brave Browser", "www.youtube.com"),
      slot("21:00", 900, "com.burbn.instagram", null, "ios"),
      slot("21:15", 900, "com.burbn.instagram", null, "ios"),
    ]);
    const s = await activitySummary(db, { day: "2026-12-16", tz: TZ, now: at("22:00"), wake: "07:00", sleep: "23:00" });
    expect(s.leisureMinutes).toBe(60);
    expect(s.intentionalLeisureMinutes).toBe(30);
    expect(s.unplannedLeisureMinutes).toBe(30);
    expect(s.byCategory.find((c) => c.category === "deep_work")?.minutes).toBe(25);
    expect(s.untracked[0]).toEqual({ start: 7 * 60, end: 9 * 60 }); // 07:00-09:00 had nothing
    expect(s.slots[9 * 4]?.category).toBe("deep_work");
    expect(s.coverage).toBeGreaterThan(0.1);
    expect(s.coverage).toBeLessThan(0.3);
  });

  it("measures recent unplanned leisure for drift, including phone sessions from Shortcuts", async () => {
    const r = await recentUnplannedLeisure(db, at("21:30"), 75);
    expect(r.minutes).toBe(30);
    expect(r.topCategory).toBe("social_media");
  });
});

describe("devices", () => {
  it("issues revocable tokens, stores only a hash, and records wake signals", async () => {
    const { device, token } = await createDevice(db, "iPhone", "ios");
    expect(device.tokenHash).not.toContain(token);
    expect((await authenticateDevice(db, token))?.id).toBe(device.id);
    expect(await authenticateDevice(db, "stw_ios_wrongwrongwrongwrongwrong")).toBeNull();
    await recordDeviceEvent(db, device.id, { type: "wake", at: at("06:40") });
    expect((await wakeTime(db, "2026-12-16", TZ))?.toISOString()).toBe(at("06:40").toISOString());
    await revokeDevice(db, device.id);
    expect(await authenticateDevice(db, token)).toBeNull();
  });

  it("pairs app open/close events into sessions", () => {
    const s = phoneSessions(
      [
        { type: "app_open", app: "Instagram", at: at("10:00") },
        { type: "app_close", app: "Instagram", at: at("10:20") },
        { type: "app_open", app: "YouTube", at: at("10:30") },
      ],
      at("10:45"),
    );
    expect(s.map((x) => [x.app, (x.end.getTime() - x.start.getTime()) / 60_000])).toEqual([
      ["Instagram", 20],
      ["YouTube", 15],
    ]);
  });
});

describe("rule precedence regression", () => {
  it("an app-level correction never re-labels known domains in that app", () => {
    const r = compileRules([...SEED_RULES, { field: "app", pattern: "^Brave Browser$", category: "other", origin: "user_correction" }]);
    expect(categorize(r, { app: "Brave Browser", domain: "www.youtube.com" })).toBe("entertainment");
    expect(categorize(r, { app: "Brave Browser", domain: "unknown-site.example" })).toBe("other");
  });
});

describe("coverage edge cases", () => {
  it("reports 0% (not 100%) before the waking day has started", async () => {
    const s = await activitySummary(db, { day: "2026-12-17", tz: TZ, now: new Date("2026-12-17T05:30:00+05:30"), wake: "07:00", sleep: "23:00" });
    expect(s.coverage).toBe(0);
  });
});

describe("untracked periods", () => {
  it("never lists time inside a declared break as untracked", async () => {
    await setMode(db, "break", { until: new Date("2026-12-18T14:00:00+05:30") }, new Date("2026-12-18T12:00:00+05:30"));
    await ingestBlocks(db, [
      { start: "2026-12-18T07:00:00+05:30", end: "2026-12-18T07:15:00+05:30", seconds: 900, source: "mac" as const, app: "Cursor" },
      { start: "2026-12-18T14:00:00+05:30", end: "2026-12-18T14:15:00+05:30", seconds: 900, source: "mac" as const, app: "Cursor" },
    ].map((b) => ({ ...b, start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString() })));
    const s = await activitySummary(db, { day: "2026-12-18", tz: TZ, now: new Date("2026-12-18T14:30:00+05:30"), wake: "07:00", sleep: "23:00" });
    expect(s.untracked).toEqual([{ start: 7 * 60 + 15, end: 12 * 60 }]);
  });
});
