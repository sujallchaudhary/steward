/**
 * Property / invariant tests for the day scheduler: thousands of random but realistic days
 * (seeded, so every failure is reproducible from its seed) checked against rules that must
 * hold for *every* timetable, whatever the scoring decides. Generator and rules: schedule-gen.ts.
 */
import { describe, expect, it } from "vitest";
import { buildDaySchedule, dayFeasibility } from "../src/planning/schedule.ts";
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

  it("meets every deadline whenever dayFeasibility says they can all be met (and every one its packing places)", () => {
    const failures: string[] = [];
    let feasibleDays = 0;
    let guaranteed = 0;
    for (let seed = 1; seed <= CASES; seed++) {
      const input = genCase(seed);
      const f = dayFeasibility(input);
      const r = buildDaySchedule(input);
      const missed = new Set(r.unscheduled.map((u) => u.key));
      const due = input.items.filter((i) => i.dueMinute !== undefined);
      if (f.feasible && due.length) {
        feasibleDays++;
        if (due.some((i) => missed.has(i.key))) failures.push(`seed ${seed}: feasible but missed ${due.filter((i) => missed.has(i.key)).map((i) => i.key)}`);
      }
      for (const j of f.jobs.filter((x) => x.fits)) {
        guaranteed++;
        if (missed.has(j.key)) failures.push(`seed ${seed}: ${j.key} fits the deadline packing but wasn't scheduled`);
      }
      // (Deadlines of placed blocks are checked by violations() in the main property.)
      if (failures.length >= 10) break;
    }
    expect(failures).toEqual([]);
    expect(feasibleDays).toBeGreaterThan(300); // not vacuous
    expect(guaranteed).toBeGreaterThan(CASES / 5);
  });

  it("is stable: rebuilding from its own timetable gives an identical plan (with or without keep)", () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const input = genCase(seed);
      const r = buildDaySchedule(input);
      expect(buildDaySchedule({ ...input, previous: { blocks: r.blocks } }), `seed ${seed}`).toEqual(r);
      expect(buildDaySchedule({ ...input, previous: { blocks: r.blocks, keep: true } }).blocks, `seed ${seed} keep`).toEqual(r.blocks);
    }
  });

  it("holds every invariant with a stale previous timetable (another day's blocks, matched by title)", () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 1500; seed++) {
      const input = genCase(seed);
      const stale = buildDaySchedule(genCase(seed + 7919)).blocks;
      for (const keep of [false, true]) {
        const v = violations(input, buildDaySchedule({ ...input, previous: { blocks: stale, keep, slipped: "item 0" } }));
        if (v.length) failures.push(`seed ${seed}${keep ? " keep" : ""}: ${v.join("; ")}`);
      }
      if (failures.length >= 10) break;
    }
    expect(failures).toEqual([]);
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
