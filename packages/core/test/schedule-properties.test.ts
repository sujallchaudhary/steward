/**
 * Property / invariant tests for the day scheduler: thousands of random but realistic days
 * (seeded, so every failure is reproducible from its seed) checked against rules that must
 * hold for *every* timetable, whatever the scoring decides. Generator and rules: schedule-gen.ts.
 */
import { describe, expect, it } from "vitest";
import { buildDaySchedule } from "../src/planning/schedule.ts";
import { genCase, violations } from "./schedule-gen.ts";

const CASES = 10_000;

describe("day scheduler properties", () => {
  it(`holds every invariant on ${CASES} random days`, () => {
    const failures: string[] = [];
    let placed = 0;
    let unscheduled = 0;
    for (let seed = 1; seed <= CASES; seed++) {
      const input = genCase(seed);
      const r = buildDaySchedule(input);
      placed += r.blocks.length;
      unscheduled += r.unscheduled.length;
      const v = violations(input, r);
      if (v.length) failures.push(`seed ${seed}: ${v.join("; ")}`);
      if (failures.length >= 10) break;
    }
    expect(failures).toEqual([]);
    // The generator must exercise both outcomes, or the test proves nothing.
    expect(placed).toBeGreaterThan(CASES);
    expect(unscheduled).toBeGreaterThan(CASES / 4);
  });

  it("is deterministic: the same day gives the same timetable", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const a = buildDaySchedule(genCase(seed));
      const b = buildDaySchedule(genCase(seed));
      expect(b).toEqual(a);
    }
  });

  it("doesn't depend on input order beyond rank (shuffled items with distinct ranks give the same timetable)", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const input = genCase(seed);
      input.items.forEach((it, i) => (it.rank = i * 2 + (it.kind === "priority" ? 0 : 1)));
      const reversed = { ...input, items: [...input.items].reverse() };
      const a = buildDaySchedule(input);
      const b = buildDaySchedule(reversed);
      expect(b.blocks, `seed ${seed}`).toEqual(a.blocks);
      expect(new Set(b.unscheduled.map((u) => u.key)), `seed ${seed}`).toEqual(new Set(a.unscheduled.map((u) => u.key)));
    }
  });

  it("never lets an item that didn't fit disturb the rest (dropping unscheduled items changes nothing)", () => {
    for (let seed = 1; seed <= 1000; seed++) {
      const input = genCase(seed);
      const r = buildDaySchedule(input);
      if (!r.unscheduled.length) continue;
      const dropped = new Set(r.unscheduled.map((u) => u.key));
      const again = buildDaySchedule({ ...input, items: input.items.filter((i) => !dropped.has(i.key)) });
      expect(again.blocks, `seed ${seed}`).toEqual(r.blocks);
    }
  });

  it("handles an empty day and a day already over", () => {
    const base = genCase(7);
    const empty = buildDaySchedule({ ...base, items: [], lunch: null });
    expect(empty).toMatchObject({ blocks: [], unscheduled: [], plannedMinutes: 0 });
    const over = buildDaySchedule({ ...base, from: base.range.end + 1 });
    expect(over.blocks).toEqual([]);
    expect(over.freeMinutes).toBe(0);
    expect(over.unscheduled.map((u) => u.key).sort()).toEqual(base.items.map((i) => i.key).sort());
  });
});
