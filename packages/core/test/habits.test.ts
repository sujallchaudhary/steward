import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DB } from "../src/db/client.ts";
import type { Energy } from "../src/db/schema.ts";
import { describeHabitDays, normalizeHabitDays } from "../src/planning/habits.ts";
import { type ScheduleHabit, type ScheduleItem, buildDaySchedule, dayFeasibility, deadlineFeasibility } from "../src/planning/schedule.ts";
import { workHoursOn } from "../src/planning/workhours.ts";
import { upsertCalendarEvents } from "../src/services/calendar.ts";
import { HabitError, addHabit, archiveHabit, formatHabit, listHabits, refreshTodayAfterHabitChange, updateHabit } from "../src/services/habits.ts";
import { savePlan } from "../src/services/plans.ts";
import { getProfile, updateProfile } from "../src/services/profile.ts";
import { attachSchedule, buildSchedule } from "../src/services/schedule.ts";
import { createTask } from "../src/services/tasks.ts";
import { buildDayContext } from "../src/services/today.ts";
import { createTestDb } from "../src/testing.ts";

const h = (hh: number, mm = 0) => hh * 60 + mm;
const energyAt = (m: number): Energy => (m >= h(9) && m < h(12) ? "high" : m >= h(13) && m < h(15) ? "low" : "medium");
const item = (p: Partial<ScheduleItem> & Pick<ScheduleItem, "key" | "minutes">): ScheduleItem => ({ title: p.key, kind: "task", energy: "medium", rank: 20, ...p });
const habit = (p: Partial<ScheduleHabit> & Pick<ScheduleHabit, "key">): ScheduleHabit => ({
  title: p.key,
  habitId: `id-${p.key}`,
  earliest: h(6),
  latest: h(9),
  ideal: h(7),
  minMinutes: 15,
  maxMinutes: 45,
  energy: "medium",
  rank: 19.5,
  ...p,
});
const base = { from: h(6), range: { start: h(6), end: h(22) }, busy: [] as Array<[number, number]>, energyAt, lunch: null, items: [] as ScheduleItem[] };

describe("habits in the scheduler", () => {
  it("sits at its ideal time at full length, with a short why", () => {
    const r = buildDaySchedule({ ...base, habits: [habit({ key: "Run" })] });
    expect(r.blocks).toEqual([{ start: h(7), end: h(7, 45), title: "Run", kind: "habit", energy: "medium", habitId: "id-Run", why: "habit · ideal 07:00" }]);
    expect(r.skipped).toBeUndefined();
  });

  it("shrinks toward its minimum before drifting far, and says so", () => {
    // A meeting at 07:30 leaves 07:00–07:25 (with the margin): 15 min at the ideal beats 45 min an hour later.
    const r = buildDaySchedule({ ...base, busy: [[h(7, 30), h(8, 30)]], postMeetingBufferMin: 0, habits: [habit({ key: "Run", earliest: h(7), latest: h(9, 30), maxMinutes: 30 })] });
    const b = r.blocks.find((x) => x.kind === "habit")!;
    expect([b.start, b.end]).toEqual([h(7), h(7, 15)]);
    expect(b.why).toBe("habit · ideal 07:00 · 15 of 30 min");
  });

  it("yields to priorities: they take the slot first and the habit moves within its window", () => {
    const r = buildDaySchedule({
      ...base,
      from: h(9),
      range: { start: h(9), end: h(12) },
      habits: [habit({ key: "Stretch", earliest: h(9), latest: h(12), ideal: h(9), minMinutes: 15, maxMinutes: 15, energy: "high" })],
      items: [item({ key: "Proposal", minutes: 90, kind: "priority", rank: 0, energy: "high" })],
    });
    expect(r.blocks.find((b) => b.title === "Proposal")!.start).toBe(h(9));
    const s = r.blocks.find((b) => b.title === "Stretch")!;
    expect(s.start).toBeGreaterThanOrEqual(h(10, 30) + 10);
  });

  it("is skipped quietly (not unscheduled) when it doesn't fit, and never costs a feasible deadline", () => {
    const input = {
      ...base,
      from: h(16),
      range: { start: h(7), end: h(18) },
      items: [item({ key: "Invoice", minutes: 90, kind: "due" as const, rank: 10, dueMinute: h(17, 45) })],
      habits: [habit({ key: "Walk", earliest: h(16), latest: h(18), ideal: h(16), minMinutes: 30, maxMinutes: 60, rank: 0 })],
    };
    expect(dayFeasibility(input).feasible).toBe(true);
    const r = buildDaySchedule(input);
    expect(r.unscheduled).toEqual([]);
    expect(r.blocks.find((b) => b.title === "Invoice")!.end).toBeLessThanOrEqual(h(17, 45));
    expect(r.skipped).toEqual([{ key: "Walk", title: "Walk", habitId: "id-Walk", reason: "no free 30 min in 16:00–18:00" }]);
  });

  it("leaves out a habit whose window is already over (past, not skipped), but reports a window too short for it", () => {
    const over = buildDaySchedule({ ...base, from: h(10), habits: [habit({ key: "Run" })] });
    expect([over.blocks, over.skipped]).toEqual([[], undefined]);
    const short = buildDaySchedule({ ...base, habits: [habit({ key: "Run", earliest: h(7), latest: h(7, 10), minMinutes: 15 })] });
    expect(short.skipped).toEqual([{ key: "Run", title: "Run", habitId: "id-Run", reason: "its window 07:00–07:10 is shorter than 15 min" }]);
  });

  it("may sit after the end of the work day (evening habits)", () => {
    const r = buildDaySchedule({ ...base, from: h(9), range: { start: h(9), end: h(18) }, habits: [habit({ key: "Read", earliest: h(21), latest: h(23), ideal: h(21, 30), minMinutes: 20, maxMinutes: 30 })] });
    expect(r.blocks.map((b) => [b.title, b.start, b.end])).toEqual([["Read", h(21, 30), h(22)]]);
  });

  it("stays put when the timetable is rebuilt from itself", () => {
    const input = { ...base, busy: [[h(7, 30), h(8)]] as Array<[number, number]>, habits: [habit({ key: "Run" })], items: [item({ key: "Email", minutes: 30 })] };
    const r = buildDaySchedule(input);
    expect(buildDaySchedule({ ...input, previous: { blocks: r.blocks } })).toEqual(r);
  });
});

describe("working hours and the post-meeting buffer", () => {
  it("keeps the minutes right after a meeting free", () => {
    const input = { ...base, from: h(9), range: { start: h(9), end: h(12) }, busy: [[h(9), h(10)]] as Array<[number, number]>, items: [item({ key: "Write", minutes: 60, energy: "high" as const, kind: "priority" as const, rank: 0 })] };
    expect(buildDaySchedule(input).blocks[0]!.start).toBe(h(10, 15)); // 5-min margin → next grid slot
    expect(buildDaySchedule({ ...input, postMeetingBufferMin: 20 }).blocks[0]!.start).toBe(h(10, 30));
  });

  it("bounds work to today's hours, leaves learning and habits alone, and says when there's no work today", () => {
    const items = [item({ key: "Report", minutes: 60, kind: "priority", rank: 0 }), item({ key: "Learn: Rust", minutes: 30, kind: "learning", rank: 30 })];
    const fri = buildDaySchedule({ ...base, from: h(9), range: { start: h(9), end: h(18) }, items, workHours: { start: h(9), end: h(15) } });
    expect(fri.blocks.find((b) => b.title === "Report")!.end).toBeLessThanOrEqual(h(15));
    const late = buildDaySchedule({ ...base, from: h(14, 30), range: { start: h(9), end: h(18) }, items, workHours: { start: h(9), end: h(15) } });
    expect(late.unscheduled).toEqual([{ key: "Report", title: "Report", minutes: 60, reason: "no free 60 min in working hours (09:00–15:00)" }]);
    expect(late.blocks.map((b) => b.title)).toEqual(["Learn: Rust"]);
    const sat = buildDaySchedule({ ...base, from: h(9), range: { start: h(9), end: h(18) }, items, workHours: null, habits: [habit({ key: "Run", earliest: h(9), latest: h(11), ideal: h(9) })] });
    expect(sat.unscheduled).toEqual([{ key: "Report", title: "Report", minutes: 60, reason: "no working hours today" }]);
    expect(sat.blocks.map((b) => b.title).sort()).toEqual(["Learn: Rust", "Run"]);
  });

  it("deadline feasibility honours a release time (work can't start before working hours)", () => {
    const f = deadlineFeasibility([{ key: "a", minutes: 60, due: h(10), release: h(9, 30) }], { from: h(8), free: [[h(8), h(12)]] });
    expect(f.feasible).toBe(false);
    expect(f.jobs[0]!.capacityBefore).toBe(30);
    expect(deadlineFeasibility([{ key: "a", minutes: 60, due: h(11), release: h(9, 30) }], { from: h(8), free: [[h(8), h(12)]] }).jobs[0]!.blocks).toEqual([[h(9, 30), h(10, 30)]]);
  });

  it("reads per-weekday hours from settings", () => {
    const s = { workHours: { MO: { start: "09:00", end: "18:00" }, FR: { start: "09:00", end: "15:00" }, SA: null } };
    expect(workHoursOn(s, 1)).toEqual({ start: h(9), end: h(18) });
    expect(workHoursOn(s, 5)).toEqual({ start: h(9), end: h(15) });
    expect(workHoursOn(s, 6)).toBeNull();
    expect(workHoursOn(s, 3)).toBeUndefined();
    expect(workHoursOn({ workHours: null }, 1)).toBeUndefined();
  });
});

describe("habit days", () => {
  it("normalises the recurrence vocabulary and rejects monthly rules and intervals", () => {
    expect(normalizeHabitDays("Weekdays")).toBe("weekdays");
    expect(normalizeHabitDays("weekly:mo,tu,we,th,fr")).toBe("weekdays");
    expect(normalizeHabitDays("weekly:SU,MO,TU,WE,TH,FR,SA")).toBe("daily");
    expect(normalizeHabitDays("weekly:su,fr,mo")).toBe("weekly:MO,FR,SU");
    expect(normalizeHabitDays("weekends")).toBe("weekly:SA,SU");
    expect(describeHabitDays("weekly:MO,FR")).toBe("Mon, Fri");
    expect(() => normalizeHabitDays("monthly:15")).toThrow(/daily, weekdays/);
    expect(() => normalizeHabitDays("daily/2")).toThrow();
    expect(() => normalizeHabitDays("sometimes")).toThrow(/Invalid habit days/);
  });
});

describe("habits service", () => {
  let db: DB;
  let close: () => Promise<void>;
  // Wednesday 16 Dec 2026, Asia/Kolkata.
  const at = (hhmm: string, dayOffset = 0) => new Date(`2026-12-${16 + dayOffset}T${hhmm}:00+05:30`);
  const NOW = at("06:00");

  beforeEach(async () => {
    ({ db, close } = await createTestDb());
    await updateProfile(db, { timezone: "Asia/Kolkata", settings: { wakeTime: "06:00", sleepTime: "23:00" } });
  });
  afterEach(() => close());

  it("adds, edits, pauses and archives habits (never deletes) and validates them", async () => {
    const run = await addHabit(db, { title: "Run", days: "weekdays", idealTime: "07:00", windowStart: "06:30", windowEnd: "09:00", minMin: 30, maxMin: 45, energy: "high" }, NOW);
    expect(formatHabit(run)).toMatch(/^[0-9a-f]{8} · Run · weekdays · ideal 07:00 · window 06:30–09:00 · 30–45 min · high energy$/);
    const read = await addHabit(db, { title: "Read", maxMin: 20 }, at("06:01"));
    expect([read.minMin, read.maxMin, read.days]).toEqual([20, 20, "daily"]);

    await expect(addHabit(db, { title: "x", minMin: 50, maxMin: 30 }, NOW)).rejects.toThrow(HabitError);
    await expect(addHabit(db, { title: "x", idealTime: "7am" }, NOW)).rejects.toThrow(/24-hour time/);
    await expect(addHabit(db, { title: "x", idealTime: "10:00", windowStart: "06:00", windowEnd: "09:00" }, NOW)).rejects.toThrow(/outside the window/);
    await expect(addHabit(db, { title: "x", windowStart: "09:00", windowEnd: "09:10", minMin: 15 }, NOW)).rejects.toThrow(/shorter than the minimum/);

    const edited = await updateHabit(db, run.id.slice(0, 8), { minMin: 60 }, NOW);
    expect([edited.minMin, edited.maxMin]).toEqual([60, 60]); // max follows a raised min
    const paused = await updateHabit(db, run.id, { active: false, idealTime: null }, NOW);
    expect(paused.active).toBe(false);
    expect(paused.idealTime).toBeNull();

    await archiveHabit(db, read.id, NOW);
    expect((await listHabits(db)).map((x) => x.title)).toEqual(["Run"]);
    expect((await listHabits(db, { includeArchived: true })).map((x) => x.title)).toEqual(["Run", "Read"]);
    await expect(updateHabit(db, read.id, { title: "Read more" }, NOW)).rejects.toThrow(/archived/);
  });

  it("puts today's habits in the timetable on matching days only, and rebuilds today after a change", async () => {
    await addHabit(db, { title: "Run", days: "weekly:MO,WE,FR", idealTime: "07:00", windowStart: "06:30", windowEnd: "09:00", minMin: 30, maxMin: 45 }, NOW);
    await addHabit(db, { title: "Swim", days: "weekly:TU,TH", idealTime: "07:00", minMin: 30, maxMin: 30 }, NOW);
    const t = await createTask(db, { title: "Write the proposal", estMin: 60, energy: "high" }, NOW);
    const plan = await savePlan(db, "2026-12-16", { priorities: [{ taskId: t.id, title: t.title }] });
    const s = await buildSchedule(db, await buildDayContext(db, NOW));
    // The priority takes the peak hours first (07:00–08:00); the habit fits around it inside its window.
    const run = s.blocks.find((b) => b.kind === "habit")!;
    expect(run).toMatchObject({ title: "Run", habitId: expect.any(String) });
    expect(run.start).toBeGreaterThanOrEqual(h(6, 30));
    expect(run.end).toBeLessThanOrEqual(h(9));
    expect(run.why).toMatch(/^habit · ideal 07:00/);
    expect(s.blocks.some((b) => b.title === "Swim")).toBe(false); // Wednesday
    await attachSchedule(db, plan.id, s);

    const walk = await addHabit(db, { title: "Walk", windowStart: "18:00", windowEnd: "20:00", minMin: 20, maxMin: 30 }, NOW);
    const after = await refreshTodayAfterHabitChange(db, NOW, `habit added: "${walk.title}"`);
    expect(after?.blocks.find((b) => b.title === "Walk")).toMatchObject({ kind: "habit", start: h(18), end: h(18, 30) });
    expect(after?.blocks.find((b) => b.title === "Run")!.start).toBe(run.start); // the rest stays put
  });

  it("uses per-weekday working hours and keeps time free after meetings by default", async () => {
    expect((await getProfile(db)).settings.postMeetingBufferMin).toBe(10);
    await updateProfile(db, { settings: { workHours: { WE: { start: "10:00", end: "14:30" } } } });
    await upsertCalendarEvents(db, [{ id: "p:standup", calendarId: "primary", summary: "Standup", start: at("10:00"), end: at("10:30") }]);
    const t = await createTask(db, { title: "Write the proposal", estMin: 60, energy: "high" }, NOW);
    const e = await createTask(db, { title: "Expenses", estMin: 30, energy: "low" }, NOW);
    await savePlan(db, "2026-12-16", { priorities: [{ taskId: t.id, title: t.title }, { taskId: e.id, title: e.title }] });
    const s = await buildSchedule(db, await buildDayContext(db, at("09:00")));
    const work = s.blocks.filter((b) => b.kind === "priority");
    expect(work).toHaveLength(2);
    for (const b of work) {
      expect(b.start).toBeGreaterThanOrEqual(h(10, 45)); // after the standup + its 10-min buffer (on the grid)
      expect(b.end).toBeLessThanOrEqual(h(14, 30));
    }
    expect(s.rhythm?.workHours).toEqual({ start: h(10), end: h(14, 30) });
  });
});
