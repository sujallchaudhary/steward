import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DB, calendarShortId, eventsByDay, findFreeTime, resolveCalendarEvent, upsertCalendarEvents } from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const NY = "America/New_York";
const base = { calendarId: "primary" };

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await upsertCalendarEvents(db, [
    // Thu 17 Dec 2026 in New York (UTC-5)
    { ...base, id: "primary:standup", summary: "Standup", start: new Date("2026-12-17T14:00:00Z"), end: new Date("2026-12-17T14:30:00Z") }, // 09:00-09:30
    { ...base, id: "primary:lunch", summary: "Lunch", start: new Date("2026-12-17T17:00:00Z"), end: new Date("2026-12-17T18:00:00Z") }, // 12:00-13:00
    { ...base, id: "primary:free", summary: "Optional talk", start: new Date("2026-12-17T19:00:00Z"), end: new Date("2026-12-17T20:00:00Z"), busy: false }, // 14:00-15:00, transparent
    { ...base, id: "primary:late", summary: "Late call", start: new Date("2026-12-18T02:00:00Z"), end: new Date("2026-12-18T03:00:00Z") }, // Thu 21:00-22:00 local, Fri in UTC
    { ...base, id: "primary:overnight", summary: "Red-eye", start: new Date("2026-12-19T04:00:00Z"), end: new Date("2026-12-19T13:00:00Z") }, // Fri 23:00 → Sat 08:00
    { ...base, id: "primary:holiday", summary: "Holiday", start: new Date("2026-12-18T00:00:00Z"), end: new Date("2026-12-19T00:00:00Z"), allDay: true }, // all day Fri 18
    { ...base, id: "primary:gone", summary: "Cancelled", start: new Date("2026-12-17T15:00:00Z"), end: new Date("2026-12-17T16:00:00Z"), status: "cancelled" },
  ]);
});
afterAll(() => close());

describe("eventsByDay", () => {
  it("groups by the user's local day, across midnight, with all-day events on their own date", async () => {
    const days = await eventsByDay(db, "2026-12-17", "2026-12-19", NY);
    const ids = Object.fromEntries(days.map((d) => [d.day, d.events.map((e) => e.id.split(":")[1])]));
    expect(ids["2026-12-17"]).toEqual(["standup", "lunch", "free", "late"]); // late call is Thursday locally, cancelled is gone
    expect(ids["2026-12-18"]).toEqual(["holiday", "overnight"]); // the all-day holiday is not shown on Thursday in New York
    expect(ids["2026-12-19"]).toEqual(["overnight"]);
  });

  it("the same events land on different days in another timezone", async () => {
    const [thu] = await eventsByDay(db, "2026-12-17", "2026-12-17", "Asia/Kolkata");
    expect(thu!.events.map((e) => e.id)).not.toContain("primary:late"); // 07:30 Fri in Kolkata
  });
});

describe("findFreeTime", () => {
  const q = { tz: NY, wake: "08:00", sleep: "22:00", fromDay: "2026-12-17", toDay: "2026-12-17" };
  const at = new Date("2026-12-17T12:00:00Z"); // 07:00 Thu in New York
  const local = (d: Date) => d.toLocaleString("en-GB", { timeZone: NY, weekday: "short", hour: "2-digit", minute: "2-digit" });

  it("works around meetings, ignores 'free' events and stays in waking hours", async () => {
    const slots = await findFreeTime(db, { ...q, minutes: 90, perDay: 5 }, at);
    expect(slots.map((s) => `${local(s.start)}-${local(s.end).slice(-5)}`)).toEqual(["Thu 09:30-11:00", "Thu 13:00-14:30"]); // 08:00-09:00 is too short; after the late call it is bedtime
    expect(local(slots[1]!.gapEnd)).toBe("Thu 21:00"); // the transparent talk doesn't block
  });

  it("honours afternoon and explicit windows", async () => {
    const afternoon = await findFreeTime(db, { ...q, minutes: 60, part: "afternoon" }, at);
    expect(afternoon.map((s) => local(s.start))).toEqual(["Thu 13:00"]);
    expect(local(afternoon[0]!.gapEnd)).toBe("Thu 17:00");
    const window = await findFreeTime(db, { ...q, minutes: 30, windowStart: "08:00", windowEnd: "09:15" }, at);
    expect(window.map((s) => local(s.start))).toEqual(["Thu 08:00"]);
    expect(await findFreeTime(db, { ...q, minutes: 120, windowStart: "08:00", windowEnd: "09:00" }, at)).toEqual([]);
  });

  it("never offers the past, and skips busy days", async () => {
    const later = new Date("2026-12-17T18:10:00Z"); // 13:10 Thu
    const [first] = await findFreeTime(db, { ...q, minutes: 30 }, later);
    expect(local(first!.start)).toBe("Thu 13:15");
    const sat = await findFreeTime(db, { ...q, fromDay: "2026-12-19", toDay: "2026-12-19", minutes: 60, part: "morning" }, at);
    expect(sat.map((s) => local(s.start))).toEqual(["Sat 08:00"]); // red-eye ends at 08:00
  });
});

describe("calendar short ids", () => {
  it("resolves a short id or full id, and rejects unknown ones", async () => {
    const short = calendarShortId("primary:lunch");
    expect(short).toMatch(/^[0-9a-f]{8}$/);
    expect((await resolveCalendarEvent(db, short)).summary).toBe("Lunch");
    expect((await resolveCalendarEvent(db, "primary:lunch")).summary).toBe("Lunch");
    await expect(resolveCalendarEvent(db, "zzzz")).rejects.toThrow(/No calendar event/);
  });
});
