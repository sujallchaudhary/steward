import { describe, expect, it } from "vitest";
import type { Energy } from "../src/db/schema.ts";
import { type ScheduleItem, buildDaySchedule, renderSchedule } from "../src/planning/schedule.ts";

const h = (hh: number, mm = 0) => hh * 60 + mm;
// A typical curve: sharp in the morning, a post-lunch dip, OK late afternoon.
const energyAt = (m: number): Energy => (m >= h(9) && m < h(12) ? "high" : m >= h(13) && m < h(15) ? "low" : "medium");
const item = (p: Partial<ScheduleItem> & Pick<ScheduleItem, "key" | "minutes">): ScheduleItem => ({ title: p.key, kind: "task", energy: "medium", rank: 20, ...p });
const base = { from: h(8, 50), range: { start: h(7), end: h(22) }, busy: [] as Array<[number, number]>, energyAt, lunch: { earliest: h(12, 30), latest: h(14), minutes: 45 } };

describe("day scheduler", () => {
  it("puts demanding work in high-energy hours and easy work in the dip, around meetings, with buffers and lunch", () => {
    const r = buildDaySchedule({
      ...base,
      busy: [[h(10), h(10, 30)]], // standup
      items: [
        item({ key: "Write the proposal", minutes: 60, energy: "high", kind: "priority", rank: 0 }),
        item({ key: "Expense report", minutes: 30, energy: "low", kind: "priority", rank: 1 }),
      ],
    });
    const at = (t: string) => r.blocks.find((b) => b.title === t)!;
    expect(at("Write the proposal").start).toBeGreaterThanOrEqual(h(9));
    expect(at("Write the proposal").end).toBeLessThanOrEqual(h(12));
    // Never overlaps the standup (plus its margin).
    expect(at("Write the proposal").end <= h(9, 55) || at("Write the proposal").start >= h(10, 35)).toBe(true);
    expect(energyAt(at("Expense report").start)).not.toBe("high"); // high-energy time is saved for hard work
    expect(at("Lunch").start).toBeGreaterThanOrEqual(h(12, 30));
    // Buffers: no two blocks touch.
    const sorted = [...r.blocks].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]!.start - sorted[i - 1]!.end).toBeGreaterThanOrEqual(0);
  });

  it("respects deadlines today, and reports what can't fit instead of dropping it", () => {
    const r = buildDaySchedule({
      ...base,
      from: h(16),
      range: { start: h(7), end: h(18) },
      items: [
        item({ key: "Send invoice", minutes: 30, kind: "due", rank: 10, dueMinute: h(17) }),
        item({ key: "Big refactor", minutes: 180, energy: "high", kind: "priority", rank: 0 }),
      ],
    });
    expect(r.blocks.find((b) => b.title === "Send invoice")!.end).toBeLessThanOrEqual(h(17));
    expect(r.unscheduled.map((u) => u.title)).toEqual(["Big refactor"]);
    expect(renderSchedule(r)).toContain("Doesn't fit today: Big refactor");
  });

  it("splits long work into stretches of at most 90 minutes with a break between", () => {
    const r = buildDaySchedule({ ...base, items: [item({ key: "Thesis chapter", minutes: 150, energy: "high", kind: "priority", rank: 0 })] });
    const parts = r.blocks.filter((b) => b.title === "Thesis chapter");
    expect(parts).toHaveLength(2);
    expect(parts.every((p) => p.end - p.start <= 90)).toBe(true);
    expect(parts[1]!.start - parts[0]!.end).toBeGreaterThanOrEqual(10);
    expect(parts.map((p) => p.part)).toEqual(["1/2", "2/2"]);
  });

  it("puts priorities before lower-ranked work, and never schedules in the past", () => {
    const r = buildDaySchedule({
      ...base,
      from: h(14, 7),
      items: [item({ key: "Nice to have", minutes: 45, rank: 20 }), item({ key: "Top priority", minutes: 45, kind: "priority", rank: 0, energy: "medium" })],
    });
    expect(r.blocks.every((b) => b.start >= h(14, 15))).toBe(true);
    const top = r.blocks.find((b) => b.title === "Top priority")!;
    const nice = r.blocks.find((b) => b.title === "Nice to have")!;
    expect(top.start).toBeLessThan(nice.start);
    expect(r.plannedMinutes).toBe(90);
  });

  it("doesn't let an easy task due tonight take prime time from a demanding priority", () => {
    const r = buildDaySchedule({
      ...base,
      from: h(8, 30),
      busy: [[h(10), h(10, 30)], [h(13), h(14)]],
      items: [
        item({ key: "Write the client proposal", minutes: 90, energy: "high", kind: "priority", rank: 1 }),
        item({ key: "Water plants", minutes: 45, energy: "low", kind: "due", rank: 10, dueMinute: h(23, 59) }),
      ],
    });
    const proposal = r.blocks.find((b) => b.title === "Write the client proposal")!;
    const plants = r.blocks.find((b) => b.title === "Water plants")!;
    expect(energyAt(proposal.start)).toBe("high");
    expect(energyAt(plants.start)).not.toBe("high");
  });

  it("still puts a tight deadline first, even ahead of priorities", () => {
    const r = buildDaySchedule({
      ...base,
      from: h(9),
      range: { start: h(7), end: h(11) },
      items: [item({ key: "Priority", minutes: 90, energy: "high", kind: "priority", rank: 0 }), item({ key: "Reply to the client", minutes: 30, kind: "due", rank: 10, dueMinute: h(10) })],
    });
    expect(r.blocks.find((b) => b.title === "Reply to the client")!.end).toBeLessThanOrEqual(h(10));
  });
});


describe("pinned blocks", () => {
  it("keeps pins fixed, flows other work around them, and doesn't schedule a pinned priority twice", () => {
    const r = buildDaySchedule({
      ...base,
      items: [
        item({ key: "Write the proposal", minutes: 60, energy: "high", kind: "priority", rank: 0, taskId: "t-prop" }),
        item({ key: "Review PRs", minutes: 90, energy: "high", kind: "priority", rank: 1 }),
      ],
      pins: [
        { id: "p1", title: "Write the proposal", start: h(15), minutes: 60, taskId: "t-prop" },
        { id: "p2", title: "Keep free", start: h(9), minutes: 120, keepFree: true },
      ],
    });
    const proposal = r.blocks.filter((b) => b.title === "Write the proposal");
    expect(proposal).toHaveLength(1); // not scheduled again by the priority
    expect(proposal[0]).toMatchObject({ start: h(15), end: h(16), kind: "priority", pinned: true, pinId: "p1", taskId: "t-prop" });
    expect(r.blocks.find((b) => b.kind === "free")).toMatchObject({ start: h(9), end: h(11), pinned: true });
    // Nothing else lands in the kept-free time or on top of a pin (with buffers).
    const prs = r.blocks.find((b) => b.title === "Review PRs")!;
    expect(prs.start >= h(11, 10) && (prs.end <= h(14, 50) || prs.start >= h(16, 10))).toBe(true);
    expect(r.plannedMinutes).toBe(150); // kept-free time isn't planned work
    expect(r.warnings).toEqual([]);
    expect(renderSchedule(r)).toContain("09:00–11:00 Keep free (pinned)");
    expect(renderSchedule(r)).toContain("15:00–16:00 Write the proposal (pinned)");
  });

  it("allows a pin over a calendar event but warns, and a pinned lunch replaces the automatic one", () => {
    const r = buildDaySchedule({
      ...base,
      busy: [[h(18), h(18, 30)]],
      items: [],
      pins: [
        { id: "g", title: "Gym", start: h(18), minutes: 60 },
        { id: "l", title: "Lunch with Priya", start: h(13, 30), minutes: 60, lunch: true },
      ],
    });
    expect(r.blocks.find((b) => b.title === "Gym")).toMatchObject({ start: h(18), end: h(19), pinned: true });
    expect(r.warnings).toEqual(['"Gym" (18:00–19:00) overlaps a calendar event (18:00–18:30)']);
    expect(r.blocks.filter((b) => b.kind === "lunch").map((b) => b.title)).toEqual(["Lunch with Priya"]);
  });
});
