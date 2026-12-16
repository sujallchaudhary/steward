/**
 * Day scheduler: regression tests for bugs the property suite found, quality scenarios, and the
 * greedy scheduler's known limitations (as `it.fails`: they start passing, and so fail, once fixed).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DB } from "../src/db/client.ts";
import type { Energy } from "../src/db/schema.ts";
import { type ScheduleInput, type ScheduleItem, buildDaySchedule } from "../src/planning/schedule.ts";
import { savePlan } from "../src/services/plans.ts";
import { updateProfile } from "../src/services/profile.ts";
import { buildSchedule } from "../src/services/schedule.ts";
import { createTask } from "../src/services/tasks.ts";
import { buildDayContext } from "../src/services/today.ts";
import { createTestDb } from "../src/testing.ts";
import { violations } from "./schedule-gen.ts";

const h = (hh: number, mm = 0) => hh * 60 + mm;
const flat = (): Energy => "medium";
/** High energy only in [a, b), medium elsewhere. */
const peak = (a: number, b: number) => (m: number): Energy => (m >= a && m < b ? "high" : "medium");
const item = (p: Partial<ScheduleItem> & Pick<ScheduleItem, "key" | "minutes">): ScheduleItem => ({ title: p.key, kind: "task", energy: "medium", rank: 20, ...p });
const day = (p: Partial<ScheduleInput>): ScheduleInput => ({ from: h(8), range: { start: h(7), end: h(22) }, busy: [], items: [], energyAt: flat, lunch: null, ...p });
/** Run the scheduler and insist the result is valid before any scenario-specific check. */
const run = (input: ScheduleInput) => {
  const r = buildDaySchedule(input);
  expect(violations(input, r)).toEqual([]);
  return r;
};
const parts = (r: ReturnType<typeof buildDaySchedule>, title: string) => r.blocks.filter((b) => b.title === title);

describe("scheduler regressions", () => {
  it("fits split work before its deadline even when the best-energy slot for part 1 would leave no room for part 2", () => {
    // Was: part 1 took the 10:00 high-energy slot, part 2 couldn't finish by 12:00, so the whole task was dropped.
    const r = run(day({ energyAt: peak(h(10), h(12)), items: [item({ key: "Report", minutes: 180, kind: "due", energy: "high", dueMinute: h(12) })] }));
    const p = parts(r, "Report");
    expect(p).toHaveLength(2);
    expect(p.at(-1)!.end).toBeLessThanOrEqual(h(12));
  });

  it("leaves room for later parts before the end of the day", () => {
    // Was: part 1 went to the 16:00 high-energy slot and part 2 had nowhere to go before 18:00.
    const r = run(day({ from: h(13), range: { start: h(7), end: h(18) }, energyAt: peak(h(16), h(18)), items: [item({ key: "Course", minutes: 180, kind: "learning", energy: "high" })] }));
    expect(parts(r, "Course")).toHaveLength(2);
    expect(r.unscheduled).toEqual([]);
  });

  it("retries split work earliest-first when a meeting blocks the room a later part needed", () => {
    // Free: 08:00–11:55 and a 55-min sliver after the 12:00–17:00 meeting. Part 1 alone prefers 10:00 (high energy),
    // after which 75 more minutes can't fit; 08:00 + 09:30 does.
    const r = run(day({ range: { start: h(7), end: h(18) }, busy: [[h(12), h(17)]], energyAt: peak(h(10), h(12)), items: [item({ key: "Deep work", minutes: 150, kind: "learning", energy: "high" })] }));
    const p = parts(r, "Deep work");
    expect(p).toHaveLength(2);
    expect(p[1]!.end).toBeLessThanOrEqual(h(11, 55));
  });

  it("splits long work into parts that add up to the work, not more", () => {
    // Was: 105 min → 2 × 60 = 120 planned minutes.
    const r = run(day({ items: [item({ key: "Essay", minutes: 105 })] }));
    expect(parts(r, "Essay").map((b) => b.end - b.start)).toEqual([60, 45]);
    expect(r.plannedMinutes).toBe(105);
  });

  it("doesn't count free time past the end of the day", () => {
    // Was 75: the 17:00 slot was counted in full though the day ends at 17:10.
    expect(run(day({ from: h(16), range: { start: h(7), end: h(17, 10) } })).freeMinutes).toBe(70);
  });

  it("keeps lunch inside the day and on the 15-minute grid", () => {
    // Was: 12:30–13:15 lunch on a day that ends at 13:00.
    const short = run(day({ range: { start: h(7), end: h(13) }, lunch: { earliest: h(12, 30), latest: h(14), minutes: 45 } }));
    expect(short.blocks.every((b) => b.end <= h(13))).toBe(true);
    // Was: lunch at 12:37 straight from a learned (off-grid) window.
    const odd = run(day({ lunch: { earliest: h(12, 37), latest: h(14), minutes: 45 } }));
    expect(odd.blocks.find((b) => b.kind === "lunch")!.start).toBe(h(12, 45));
  });

  it("starts the day on the grid when wake time isn't on it", () => {
    const r = run(day({ from: h(5), range: { start: h(6, 50), end: h(12) }, lunch: { earliest: h(6), latest: h(8), minutes: 30 }, items: [item({ key: "Run", minutes: 30 })] }));
    expect(r.blocks.every((b) => b.start % 15 === 0 && b.start >= h(7))).toBe(true);
  });
});

describe("scheduler quality", () => {
  it("puts a demanding priority in a free high-energy slot, not the low-energy dip, even around meetings", () => {
    const energyAt = (m: number): Energy => (m >= h(13) && m < h(15) ? "low" : m >= h(15) && m < h(17) ? "high" : "medium");
    const r = run(day({ from: h(13), busy: [[h(15), h(15, 30)]], energyAt, items: [item({ key: "Design review prep", minutes: 60, kind: "priority", energy: "high", rank: 0 })] }));
    const b = parts(r, "Design review prep")[0]!;
    expect(energyAt(b.start)).toBe("high");
    expect(energyAt(b.end - 1)).toBe("high");
  });

  it("never lets lunch displace a calendar event; it moves after the meeting instead", () => {
    const r = run(day({ busy: [[h(12, 30), h(13, 30)]], lunch: { earliest: h(12, 30), latest: h(14, 30), minutes: 45 } }));
    const lunch = r.blocks.find((b) => b.kind === "lunch")!;
    expect(lunch.start).toBeGreaterThanOrEqual(h(13, 35));
  });

  it("skips lunch rather than overlap back-to-back meetings", () => {
    const r = run(day({ busy: [[h(12), h(13)], [h(13), h(14, 30)]], lunch: { earliest: h(12, 30), latest: h(14, 30), minutes: 45 } }));
    expect(r.blocks.find((b) => b.kind === "lunch")).toBeUndefined();
  });

  it("drops an impossible or already-passed deadline with a reason instead of scheduling it late", () => {
    const r = run(day({ from: h(10), items: [item({ key: "Too late", minutes: 60, dueMinute: h(9) }), item({ key: "Too big", minutes: 120, dueMinute: h(11) })] }));
    expect(r.blocks).toEqual([]);
    expect(r.unscheduled.map((u) => u.reason)).toEqual(["no free 60 min before 09:00", "no free 120 min before 11:00"]);
  });

  it("a later, unrelated failure never changes what was already placed (dropping unscheduled items is a no-op)", () => {
    const input = day({ range: { start: h(7), end: h(12) }, items: [item({ key: "A", minutes: 90, rank: 0 }), item({ key: "Huge", minutes: 300, rank: 1 }), item({ key: "B", minutes: 60, rank: 2 })] });
    const r = run(input);
    expect(r.unscheduled.map((u) => u.key)).toEqual(["Huge"]);
    expect(run({ ...input, items: input.items.filter((i) => i.key !== "Huge") }).blocks).toEqual(r.blocks);
  });
});

/**
 * Known limitations of the greedy scheduler (one item at a time, never moving what's placed).
 * Fixing these needs backtracking or a small search (see the report in the commit); until then
 * they're documented here. `it.fails` passes while the limitation exists.
 */
describe("scheduler known limitations", () => {
  it.fails("two tight deadlines: the first takes its best-energy slot and squeezes out the second", () => {
    // A (due 10:00) takes 09:00–10:00 for the high energy; B (due 10:15) can't fit. A at 08:00 + B at 09:15 would.
    const r = buildDaySchedule(
      day({ energyAt: peak(h(9), h(10)), items: [item({ key: "A", minutes: 60, energy: "high", kind: "due", dueMinute: h(10) }), item({ key: "B", minutes: 60, energy: "low", kind: "due", dueMinute: h(10, 15) })] }),
    );
    expect(r.unscheduled).toEqual([]);
  });

  it.fails("a deadline more than 3 hours away can be crowded out by higher-ranked priorities", () => {
    // Six 1-hour priorities fill 08:00–15:15; the 15:00 deadline (not "tight") is missed though they could move after it.
    const priorities = Array.from({ length: 6 }, (_, i) => item({ key: `P${i}`, minutes: 60, kind: "priority", rank: i }));
    const r = buildDaySchedule(day({ range: { start: h(7), end: h(18) }, items: [...priorities, item({ key: "Invoice", minutes: 60, kind: "due", rank: 10, dueMinute: h(15) })] }));
    expect(r.unscheduled).toEqual([]);
  });

  it("night owls: a high-energy evening beats a low-energy morning for demanding work (fixed: earliness capped at 4 h)", () => {
    // Priorities lose 0.5 per hour of delay; 13 hours later outweighs high (+3) vs low (-2) energy fit.
    const owl = (m: number): Energy => (m >= h(20) ? "high" : m < h(12) ? "low" : "medium");
    const r = buildDaySchedule(day({ from: h(7), range: { start: h(7), end: h(23) }, energyAt: owl, items: [item({ key: "Write", minutes: 90, kind: "priority", energy: "high", rank: 0 })] }));
    expect(owl(r.blocks[0]!.start)).toBe("high");
  });
});

describe("timetable service regressions", () => {
  let db: DB;
  let close: () => Promise<void>;
  const at = (iso: string) => new Date(`${iso}+05:30`);
  beforeEach(async () => {
    ({ db, close } = await createTestDb());
    await updateProfile(db, { timezone: "Asia/Kolkata", settings: { wakeTime: "07:30", sleepTime: "23:30" } });
  });
  afterEach(() => close());

  it("doesn't treat a task due tomorrow morning as due this morning", async () => {
    // Was: at 18:00, a priority due tomorrow 08:00 got dueMinute 08:00 today and was reported as "no free 60 min before 08:00".
    const now = at("2026-12-16T18:00:00");
    const t = await createTask(db, { title: "Prep slides", estMin: 60, dueAt: at("2026-12-17T08:00:00") }, now);
    await savePlan(db, "2026-12-16", { priorities: [{ taskId: t.id, title: t.title }] });
    const s = await buildSchedule(db, await buildDayContext(db, now));
    expect(s.unscheduled).toEqual([]);
    expect(s.blocks.find((b) => b.title === "Prep slides")).toBeTruthy();
  });
});
