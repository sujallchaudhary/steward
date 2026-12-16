import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../src/testing.ts";
import type { DB } from "../src/db/client.ts";
import { insights } from "../src/db/schema.ts";
import { appendMessage } from "../src/services/messages.ts";
import { containsSecret } from "../src/services/guardrails.ts";
import {
  conversationAround,
  currentMemories,
  decideMemory,
  editMemory,
  getCursor,
  maintainMemory,
  memoryArchive,
  pendingMemories,
  remember,
  restoreMemory,
  retireMemory,
  setCursor,
  userMessagesAfter,
} from "../src/services/memory.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T12:00:00Z");
const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

describe("memory", () => {
  it("confirms what the user said, and a repeat adds evidence instead of a duplicate", async () => {
    const a = await remember(db, { text: "Prefers calls after 4pm", kind: "preference", source: "stated", quote: "calls after 4pm please", sourceMessageIds: [1] }, NOW);
    expect(a.outcome).toBe("added");
    expect(a.memory.status).toBe("confirmed");
    const b = await remember(db, { text: "prefers calls after 4 PM.", kind: "preference", source: "stated", sourceMessageIds: [2] }, NOW);
    expect(b.outcome).toBe("reinforced");
    expect(b.memory).toMatchObject({ id: a.memory.id, evidenceCount: 2, sourceMessageIds: [1, 2] });
    expect((await currentMemories(db, NOW)).filter((m) => m.text.toLowerCase().includes("calls"))).toHaveLength(1);
  });

  it("corrections retire the old memory with a link instead of deleting it", async () => {
    const old = await remember(db, { text: "Lives in Pune", kind: "fact", source: "stated" }, NOW);
    const r = await remember(db, { text: "Lives in Bengaluru", kind: "fact", source: "stated", replaces: old.memory.id.slice(0, 8) }, NOW);
    expect(r.outcome).toBe("replaced");
    expect(r.replaced).toMatchObject({ status: "expired", retiredReason: "superseded", supersededBy: r.memory.id });
    const current = (await currentMemories(db, NOW)).map((m) => m.text);
    expect(current).toContain("Lives in Bengaluru");
    expect(current).not.toContain("Lives in Pune");
    expect((await memoryArchive(db)).map((m) => m.text)).toContain("Lives in Pune");
  });

  it("background suggestions wait for the user's OK; confirming a correction retires what it replaces", async () => {
    const cur = await remember(db, { text: "Runs on Tuesdays", kind: "routine", source: "stated" }, NOW);
    const s = await remember(db, { text: "Runs on Wednesdays", kind: "routine", source: "reflection", quote: "moved my run to wednesday", replaces: cur.memory.id }, NOW);
    expect(s.outcome).toBe("proposed");
    expect((await currentMemories(db, NOW)).map((m) => m.text)).toContain("Runs on Tuesdays"); // not yet
    expect((await pendingMemories(db)).map((m) => m.text)).toContain("Runs on Wednesdays");
    await decideMemory(db, s.memory.id, "confirm", NOW);
    const texts = (await currentMemories(db, NOW)).map((m) => m.text);
    expect(texts).toContain("Runs on Wednesdays");
    expect(texts).not.toContain("Runs on Tuesdays");

    const no = await remember(db, { text: "Hates coffee", kind: "preference", source: "reflection", quote: "ugh coffee" }, NOW);
    await decideMemory(db, no.memory.id, "reject", NOW);
    expect((await currentMemories(db, NOW)).map((m) => m.text)).not.toContain("Hates coffee");
  });

  it("editing keeps history, retiring and restoring work, and secrets are refused", async () => {
    const m = await remember(db, { text: "Sister Priya lives in Delhi", kind: "person", source: "stated" }, NOW);
    const edited = await editMemory(db, m.memory.id, { text: "Sister Priya lives in Mumbai" }, NOW);
    expect(edited.text).toBe("Sister Priya lives in Mumbai");
    const [old] = await db.select().from(insights).where((await import("drizzle-orm")).eq(insights.id, m.memory.id));
    expect(old).toMatchObject({ status: "expired", supersededBy: edited.id });

    await retireMemory(db, edited.id, "outdated", NOW);
    expect((await currentMemories(db, NOW)).map((x) => x.id)).not.toContain(edited.id);
    await restoreMemory(db, edited.id, NOW);
    expect((await currentMemories(db, NOW)).map((x) => x.id)).toContain(edited.id);

    await expect(remember(db, { text: "Card is 4111 1111 1111 1111", kind: "fact", source: "stated" }, NOW)).rejects.toThrow(/card number/);
  });

  it("plans stop loading after their date; maintenance expires, merges duplicates and drops stale suggestions", async () => {
    await remember(db, { text: "Trip to Goa next week", kind: "plan", source: "stated", expiresAt: later(7) }, NOW);
    expect((await currentMemories(db, later(8))).map((m) => m.text)).not.toContain("Trip to Goa next week"); // hidden at once
    await db.insert(insights).values([
      { text: "Vegetarian", kind: "preference", status: "confirmed", source: "stated", evidenceCount: 2, createdAt: NOW },
      { text: "vegetarian.", kind: "preference", status: "confirmed", source: "stated", evidenceCount: 1, createdAt: NOW },
    ]);
    await remember(db, { text: "Maybe likes jazz", kind: "preference", source: "reflection", quote: "jazz" }, NOW);

    const r = await maintainMemory(db, later(40));
    expect(r.expired).toBeGreaterThanOrEqual(1);
    expect(r.merged).toBe(1);
    expect(r.stale).toBeGreaterThanOrEqual(1);
    const veg = (await currentMemories(db, later(40))).filter((m) => m.text.toLowerCase().startsWith("vegetarian"));
    expect(veg).toHaveLength(1);
    expect(veg[0]!.evidenceCount).toBe(3);
    expect((await memoryArchive(db)).find((m) => m.text === "Trip to Goa next week")?.retiredReason).toBe("expired");
  });

  it("cursors, settled user messages and conversation context", async () => {
    const m1 = await appendMessage(db, "user", "first", undefined, NOW);
    await appendMessage(db, "assistant", "reply", undefined, NOW);
    const m3 = await appendMessage(db, "user", "too recent", undefined, later(1));
    const settled = await userMessagesAfter(db, 0, { before: later(0.5) });
    expect(settled.map((m) => m.content)).toEqual(["first"]);
    await setCursor(db, "t", Number(m1.id));
    expect(await getCursor(db, "t")).toBe(Number(m1.id));
    expect((await conversationAround(db, Number(m1.id) + 1, 1)).map((m) => m.content)).toEqual(["first", "reply", "too recent"]);
    void m3;
  });
});

describe("secret filter", () => {
  it("catches card numbers (Luhn-checked, split or not) and keys split across lines, not phone numbers", () => {
    expect(containsSecret("my card 4111-1111-1111-1111 exp 12/29")).toBe(true);
    expect(containsSecret("5500 0000 0000 0004")).toBe(true);
    expect(containsSecret("sk-ant-api03-\nabcdefghijklmnopqrstuvwxyz")).toBe(true);
    expect(containsSecret("call me on +91 98765 43210")).toBe(false);
    expect(containsSecret("order 4111 1111 1111 1112")).toBe(false); // fails Luhn
  });
});

describe("timezones", () => {
  it("stores and returns current IANA names, so Postgres accepts them", async () => {
    const { canonicalTimezone } = await import("../src/time.ts");
    const { getProfile, updateProfile } = await import("../src/services/profile.ts");
    expect(canonicalTimezone("Asia/Calcutta")).toBe("Asia/Kolkata");
    expect(canonicalTimezone("Europe/London")).toBe("Europe/London");
    await updateProfile(db, { timezone: "Asia/Calcutta" });
    expect((await getProfile(db)).timezone).toBe("Asia/Kolkata");
    // A row saved before this fix is fixed on read too.
    await db.execute((await import("drizzle-orm")).sql`update profile set timezone = 'Asia/Calcutta' where id = 1`);
    expect((await getProfile(db)).timezone).toBe("Asia/Kolkata");
  });
});

describe("memory archive", () => {
  it("shows a plan as archived the moment its date passes, and restoring brings it back", async () => {
    const r = await remember(db, { text: "Dentist on 20 Dec", kind: "plan", source: "stated", expiresAt: later(4) }, NOW);
    const after = later(5); // before any nightly upkeep has run
    expect((await currentMemories(db, after)).map((m) => m.id)).not.toContain(r.memory.id);
    const archived = (await memoryArchive(db, after)).find((m) => m.id === r.memory.id);
    expect(archived).toMatchObject({ status: "expired", retiredReason: "expired" });

    await restoreMemory(db, r.memory.id, after);
    expect((await currentMemories(db, after)).map((m) => m.id)).toContain(r.memory.id);
    expect((await memoryArchive(db, after)).map((m) => m.id)).not.toContain(r.memory.id);
  });
});
