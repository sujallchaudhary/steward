/**
 * Property / invariant tests for the day scheduler: thousands of random but realistic days
 * (seeded, so every failure is reproducible from its seed) checked against rules that must
 * hold for *every* timetable, whatever the scoring decides. Generator and rules: schedule-gen.ts.
 */
import { describe, expect, it } from "vitest";
import { WEEKDAY_CODES } from "../src/db/schema.ts";
import { type HabitLike, habitWeekdays, habitsForDay, normalizeHabitDays, weekdayOf } from "../src/planning/habits.ts";
import { buildDaySchedule, dayFeasibility } from "../src/planning/schedule.ts";
import { genCase, rng, violations } from "./schedule-gen.ts";

const CASES = 10_000;

describe("day scheduler properties", () => {
  it(`holds every invariant on ${CASES} random days`, () => {
    const failures: string[] = [];
    let placed = 0;
    let unscheduled = 0;
    let habitsPlaced = 0;
    let habitsShortened = 0;
    let habitsSkipped = 0;
    let workHoursDays = 0;
    for (let seed = 1; seed <= CASES; seed++) {
      const input = genCase(seed);
      const r = buildDaySchedule(input);
      placed += r.blocks.length;
      unscheduled += r.unscheduled.length;
      const hb = r.blocks.filter((b) => b.kind === "habit");
      habitsPlaced += hb.length;
      habitsShortened += hb.filter((b) => b.end - b.start < input.habits!.find((h) => h.title === b.title)!.maxMinutes).length;
      habitsSkipped += r.skipped?.length ?? 0;
      if (input.workHours !== undefined && r.blocks.some((b) => b.kind === "priority" || b.kind === "task" || b.kind === "due")) workHoursDays++;
      const v = violations(input, r);
      if (v.length) failures.push(`seed ${seed}: ${v.join("; ")}`);
      if (failures.length >= 10) break;
    }
    expect(failures).toEqual([]);
    // The generator must exercise both outcomes, or the test proves nothing.
    expect(placed).toBeGreaterThan(CASES);
    expect(unscheduled).toBeGreaterThan(CASES / 4);
    expect(habitsPlaced).toBeGreaterThan(CASES / 5);
    expect(habitsShortened).toBeGreaterThan(50);
    expect(habitsSkipped).toBeGreaterThan(CASES / 20);
    expect(workHoursDays).toBeGreaterThan(CASES / 20);
  });

  it("puts habits only on their days (and only active, unarchived ones)", () => {
    const r = rng(42);
    const rules = ["daily", "weekdays", "weekends", "weekly:MO", "weekly:TU,TH", "weekly:SA", "weekly:MO,WE,FR,SU", "WEEKLY:fr,mo"];
    for (let n = 0; n < 2000; n++) {
      const day = new Date(Date.UTC(2026, 0, 1) + r.int(0, 800) * 86_400_000).toISOString().slice(0, 10);
      const habits: HabitLike[] = Array.from({ length: r.int(1, 4) }, (_, i) => ({
        id: `h${i}`,
        title: `habit ${i}`,
        days: r.pick(rules),
        idealTime: r.chance(0.5) ? "07:00" : null,
        windowStart: r.chance(0.5) ? "06:00" : null,
        windowEnd: r.chance(0.5) ? "09:00" : null,
        minMin: 15,
        maxMin: 30,
        energy: "medium",
        active: r.chance(0.85),
        archivedAt: r.chance(0.1) ? new Date(0) : null,
      }));
      const got = habitsForDay(habits, day, { wake: 7 * 60, sleep: 23 * 60 }).map((h) => h.habitId);
      const code = WEEKDAY_CODES[weekdayOf(day)]!;
      const runsOn = (rule: string) => {
        const nrm = normalizeHabitDays(rule);
        return nrm === "daily" || (nrm === "weekdays" ? !["SA", "SU"].includes(code) : nrm.slice(7).split(",").includes(code));
      };
      const want = habits.filter((h) => h.active && !h.archivedAt && runsOn(h.days)).map((h) => h.id);
      expect(got, `${day} (${code})`).toEqual(want);
      for (const h of habits) expect(habitWeekdays(h.days).includes(weekdayOf(day))).toBe(runsOn(h.days));
    }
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
