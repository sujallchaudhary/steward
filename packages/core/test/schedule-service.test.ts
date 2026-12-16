import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../src/testing.ts";
import type { DB } from "../src/db/client.ts";
import { activityBlocks, calendarEvents, dayPlans, goals, modes, schedulePins, tasks } from "../src/db/schema.ts";
import { updateProfile } from "../src/services/profile.ts";
import { createTask } from "../src/services/tasks.ts";
import { savePlan } from "../src/services/plans.ts";
import { buildDayContext, renderDay } from "../src/services/today.ts";
import { learnedRhythm } from "../src/services/rhythm.ts";
import { detectMatters } from "../src/services/detectors.ts";
import { attachSchedule, buildSchedule, energyProfile, learnedPace, nowAndNext, plannedMinutes, reschedule, reshuffleIfSlipped } from "../src/services/schedule.ts";
import { activePins, pinBlock, unpinBlock } from "../src/services/pins.ts";
import { upsertCalendarEvents } from "../src/services/calendar.ts";

let db: DB;
let close: () => Promise<void>;
// 09:00 in Asia/Kolkata (UTC+5:30), Wednesday 16 Dec 2026.
const at = (hhmm: string, dayOffset = 0) => new Date(new Date(`2026-12-${16 + dayOffset}T${hhmm}:00+05:30`).getTime());
const NOW = at("09:00");

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata", settings: { wakeTime: "07:30", sleepTime: "23:30" } });
});
afterEach(() => close());

describe("pace", () => {
  it("learns how long tasks really take from focus sessions (median of 3+), else trusts estimates", async () => {
    expect(await learnedPace(db, NOW)).toEqual({ multiplier: 1, samples: 0 });
    const runs: Array<[number, number]> = [[30, 45], [60, 90], [20, 28], [40, 200]]; // estimate, actual minutes
    for (const [i, [est, actual]] of runs.entries()) {
      const t = await createTask(db, { title: `t${i}`, estMin: est }, at("08:00", -3));
      const start = at("10:00", -2 + 0 * i);
      await db.insert(modes).values({ kind: "focus", taskId: t.id, startedAt: start, endedAt: new Date(start.getTime() + actual * 60_000) });
      await db.update(tasks).set({ status: "done", completedAt: at("12:00", -2) }).where(eq(tasks.id, t.id));
    }
    const pace = await learnedPace(db, NOW);
    expect(pace.samples).toBe(4);
    expect(pace.multiplier).toBe(1.5); // median of 1.4, 1.5, 1.5, 5: the one 5× marathon doesn't skew it
    expect(plannedMinutes({ estMin: 40, kind: "task" }, pace)).toBe(60); // 40 × 1.5 = 60
    expect(plannedMinutes({ estMin: null, kind: "follow_up" }, { multiplier: 1, samples: 0 })).toBe(15);
  });
});

describe("energy", () => {
  it("uses a default curve until there's enough tracked focus, then learns the user's real hours", async () => {
    const profile = { timezone: "Asia/Kolkata", settings: { wakeTime: "07:30" } } as never;
    const d = await energyProfile(db, profile, NOW);
    expect(d.source).toBe("default");
    expect(d.at(9 * 60 + 30)).toBe("high");
    expect(d.at(14 * 60)).toBe("low");
    // A night owl: deep work 20:00–23:00 on 6 days.
    for (let day = 1; day <= 6; day++) {
      for (const hh of ["20:00", "21:00", "22:00"]) {
        const start = at(hh, -day);
        await db.insert(activityBlocks).values({ start, end: new Date(start.getTime() + 3_600_000), seconds: 3000, source: "mac", category: "deep_work" });
      }
      const start = at("10:00", -day);
      await db.insert(activityBlocks).values({ start, end: new Date(start.getTime() + 3_600_000), seconds: 600, source: "mac", category: "deep_work" });
    }
    const learned = await energyProfile(db, profile, NOW);
    expect(learned.source).toBe("learned");
    expect(learned.at(21 * 60)).toBe("high");
    expect(learned.at(10 * 60)).toBe("low");
    expect(learned.bestHours).toBe("20:00–23:00");
  });
});

describe("today's timetable", () => {
  it("turns the plan into a timetable: priorities in high-energy time, due items, learning, lunch", async () => {
    const proposal = await createTask(db, { title: "Write the proposal", estMin: 90, energy: "high" }, NOW);
    const expenses = await createTask(db, { title: "Expense report", estMin: 30, energy: "low" }, NOW);
    await createTask(db, { title: "Pay electricity bill", estMin: 15, dueAt: at("17:00") }, NOW);
    await savePlan(db, "2026-12-16", { priorities: [{ taskId: proposal.id, title: proposal.title }, { taskId: expenses.id, title: expenses.title }] });
    const s = await buildSchedule(db, await buildDayContext(db, NOW));
    const block = (t: string) => s.blocks.find((b) => b.title === t)!;
    expect(block("Write the proposal").start).toBeGreaterThanOrEqual(9 * 60);
    expect(block("Write the proposal").end).toBeLessThanOrEqual(13 * 60);
    expect(block("Pay electricity bill").end).toBeLessThanOrEqual(17 * 60);
    expect(block("Lunch")).toBeTruthy();
    expect(s.pace.samples).toBe(0);
    expect(s.energy.source).toBe("default");
    expect(nowAndNext(s, 8 * 60).next?.title).toBe(s.blocks[0]!.title);
  });

  it("reshuffles once a planned block slips, tells the user once, and stops after 3 times a day", async () => {
    const t = await createTask(db, { title: "Write the proposal", estMin: 60, energy: "high" }, NOW);
    const plan = await savePlan(db, "2026-12-16", { priorities: [{ taskId: t.id, title: t.title }] });
    await db.update(dayPlans).set({ createdAt: at("08:00") }).where(eq(dayPlans.id, plan.id));
    await attachSchedule(db, plan.id, await buildSchedule(db, await buildDayContext(db, at("08:00"))));

    const later = at("12:30"); // the morning block has passed and the task isn't done
    const r = await reshuffleIfSlipped(db, await buildDayContext(db, later));
    expect(r?.slipped).toBe("Write the proposal");
    const moved = r!.schedule.blocks.find((b) => b.title === "Write the proposal");
    expect(moved!.start).toBeGreaterThanOrEqual(12 * 60 + 30);

    const ctx = await buildDayContext(db, later);
    expect(ctx.plan?.rationale).toMatch(/^auto-reshuffle/);
    const matters = await detectMatters(db, ctx);
    const m = matters.find((x) => x.key.startsWith("plan_slipping:2026-12-16:v"));
    expect(m?.summary).toMatch(/slipped, so the rest of today was reshuffled: it's now/);

    // Not again within the hour; and at most 3 automatic reshuffles a day.
    expect(await reshuffleIfSlipped(db, ctx)).toBeNull();
    for (let i = 0; i < 3; i++) await savePlan(db, "2026-12-16", { priorities: ctx.plan!.priorities, rationale: `auto-reshuffle: "x" slipped` });
    const last = await buildDayContext(db, at("20:00"));
    await db.update(dayPlans).set({ createdAt: at("12:00") }).where(eq(dayPlans.id, last.plan!.id));
    expect(await reshuffleIfSlipped(db, await buildDayContext(db, at("20:00")))).toBeNull();
  });
});

describe("stable reshuffles", () => {
  it("after a slip keeps still-valid blocks where they were and says what moved; reshuffling again changes nothing", async () => {
    const proposal = await createTask(db, { title: "Write the proposal", estMin: 60, energy: "high" }, NOW);
    const plants = await createTask(db, { title: "Water plants", estMin: 30, energy: "low" }, NOW);
    const plan = await savePlan(db, "2026-12-16", { priorities: [{ taskId: proposal.id, title: proposal.title }], queue: [{ taskId: plants.id, title: plants.title }] });
    await db.update(dayPlans).set({ createdAt: at("08:00") }).where(eq(dayPlans.id, plan.id));
    const before = await buildSchedule(db, await buildDayContext(db, at("08:00")));
    await attachSchedule(db, plan.id, before);
    expect(before.blocks.find((b) => b.title === "Write the proposal")!.why).toContain("peak energy");

    const r = await reshuffleIfSlipped(db, await buildDayContext(db, at("12:30")));
    expect(r?.slipped).toBe("Write the proposal");
    const work = (s: { blocks: Array<{ title: string; start: number; end: number; kind: string }> }, after: number) =>
      s.blocks.filter((b) => b.kind !== "lunch" && b.start >= after && b.title !== "Write the proposal").map((b) => [b.title, b.start, b.end]);
    const kept = work(before, 12 * 60 + 45);
    expect(kept.length).toBeGreaterThan(0); // the plants were planned for the afternoon dip
    expect(work(r!.schedule, 12 * 60 + 45)).toEqual(kept);
    expect(r!.schedule.blocks.find((b) => b.title === "Write the proposal")!.why).toMatch(/^slipped from \d\d:\d\d/);

    // A manual reshuffle with nothing changed gives the identical timetable.
    const again = await reschedule(db, await buildDayContext(db, at("12:30")), "reshuffled");
    expect(again.schedule.blocks).toEqual(r!.schedule.blocks);
  });
});

describe("pins", () => {
  const h = (hh: number, mm = 0) => hh * 60 + mm;
  const pinnedOf = (s: { blocks: Array<{ title: string; start: number; pinned?: boolean }> }, title: string) => s.blocks.filter((b) => b.title === title);

  it("pins a priority to a time: placed once, kept across replans and reshuffles, moved by pinning again, released by unpin", async () => {
    const proposal = await createTask(db, { title: "Write the proposal", estMin: 60, energy: "high" }, NOW);
    const review = await createTask(db, { title: "Review PRs", estMin: 45, energy: "medium" }, NOW);
    await savePlan(db, "2026-12-16", { priorities: [{ taskId: proposal.id, title: proposal.title }, { taskId: review.id, title: review.title }] });

    const r = await pinBlock(db, await buildDayContext(db, NOW), { taskId: proposal.id.slice(0, 8), start: h(15) });
    expect(r.pin).toMatchObject({ title: "Write the proposal", startMin: h(15), minutes: 60 }); // length from the estimate
    expect(r.warnings).toEqual([]);
    expect(pinnedOf(r.schedule, "Write the proposal")).toEqual([expect.objectContaining({ start: h(15), end: h(16), kind: "priority", pinned: true, pinId: r.pin.id })]);

    // A replan (new plan version) and a manual reshuffle later on keep it where it is.
    await savePlan(db, "2026-12-16", { priorities: [{ taskId: review.id, title: review.title }, { taskId: proposal.id, title: proposal.title }], rationale: "replanned" });
    const later = await buildDayContext(db, at("11:00"));
    expect((await buildSchedule(db, later)).blocks.find((b) => b.title === "Write the proposal")).toMatchObject({ start: h(15), pinned: true });
    const { schedule } = await reschedule(db, later, "reshuffled");
    expect(pinnedOf(schedule, "Write the proposal")).toEqual([expect.objectContaining({ start: h(15), pinned: true })]);

    // "Move the proposal to 5pm": the same task moves instead of being pinned twice.
    const moved = await pinBlock(db, await buildDayContext(db, at("11:00")), { taskId: proposal.id, start: h(17) });
    expect(moved.moved?.startMin).toBe(h(15));
    expect(await activePins(db, "2026-12-16")).toHaveLength(1);
    expect(pinnedOf(moved.schedule, "Write the proposal").map((b) => b.start)).toEqual([h(17)]);

    // Unpin: the row is kept (no deletes) and the task goes back to being scheduled freely.
    const un = await unpinBlock(db, await buildDayContext(db, at("11:00")), { title: "write the proposal" });
    expect(un.pin.id).toBe(moved.pin.id);
    expect(await activePins(db, "2026-12-16")).toHaveLength(0);
    expect((await db.select().from(schedulePins)).every((p) => p.removedAt)).toBe(true);
    const free = un.schedule.blocks.find((b) => b.title === "Write the proposal");
    expect(free?.pinned).toBeUndefined();
    await expect(unpinBlock(db, await buildDayContext(db, at("11:00")), { title: "gym" })).rejects.toThrow(/Nothing is pinned/);
  });

  it("auto-reshuffle never moves a pin, and a slipped pin alone doesn't trigger one", async () => {
    const pinned = await createTask(db, { title: "Call the bank", estMin: 30 }, NOW);
    const plan = await savePlan(db, "2026-12-16", { priorities: [{ taskId: pinned.id, title: pinned.title }] });
    await db.update(dayPlans).set({ createdAt: at("08:00") }).where(eq(dayPlans.id, plan.id));
    const r = await pinBlock(db, await buildDayContext(db, at("08:00")), { taskId: pinned.id, start: h(9, 30) });
    await db.update(dayPlans).set({ createdAt: at("08:00") }); // as if planned and pinned early
    expect(r.schedule.blocks.find((b) => b.title === "Call the bank")).toMatchObject({ start: h(9, 30), pinned: true });

    // 12:30: the pinned call has passed undone, but reshuffling can't move it.
    expect(await reshuffleIfSlipped(db, await buildDayContext(db, at("12:30")))).toBeNull();

    // An unpinned priority slips → reshuffle, and the evening pin stays put.
    const other = await createTask(db, { title: "Write the proposal", estMin: 60, energy: "high" }, NOW);
    const ctx8 = await buildDayContext(db, at("08:00"));
    const gym = await pinBlock(db, ctx8, { title: "Gym", start: h(18) });
    const v = await savePlan(db, "2026-12-16", { priorities: [{ taskId: pinned.id, title: pinned.title }, { taskId: other.id, title: other.title }] });
    await db.update(dayPlans).set({ createdAt: at("08:00") }).where(eq(dayPlans.id, v.id));
    await attachSchedule(db, v.id, await buildSchedule(db, await buildDayContext(db, at("08:00"))));
    const s = await reshuffleIfSlipped(db, await buildDayContext(db, at("12:30")));
    expect(s?.slipped).toBe("Write the proposal");
    expect(s!.schedule.blocks.find((b) => b.title === "Gym")).toMatchObject({ start: h(18), end: h(19), pinned: true, pinId: gym.pin.id });
    expect(s!.schedule.blocks.find((b) => b.title === "Call the bank")).toMatchObject({ start: h(9, 30), pinned: true });
    expect(s!.schedule.blocks.find((b) => b.title === "Write the proposal")!.start).toBeGreaterThanOrEqual(h(12, 30));
  });

  it("flags a pin over a calendar event, keeps 'keep free' time empty, and a pinned lunch replaces the automatic one", async () => {
    await upsertCalendarEvents(db, [{ id: "p:sync", calendarId: "primary", summary: "Sync", start: at("16:30"), end: at("17:00") }]);
    const deep = await createTask(db, { title: "Deep work", estMin: 240, energy: "high" }, NOW);
    await savePlan(db, "2026-12-16", { priorities: [{ taskId: deep.id, title: deep.title }] });
    const free = await pinBlock(db, await buildDayContext(db, NOW), { start: h(16), minutes: 60, keepFree: true });
    expect(free.warnings).toEqual(['"Keep free" (16:00–17:00) overlaps a calendar event (16:30–17:00)']);
    expect(free.schedule.warnings).toEqual(free.warnings);
    const lunch = await pinBlock(db, await buildDayContext(db, NOW), { title: "Lunch with Priya", start: h(13, 30) });
    const s = lunch.schedule;
    expect(s.blocks.filter((b) => b.kind === "lunch")).toEqual([expect.objectContaining({ title: "Lunch with Priya", start: h(13, 30), end: h(14, 30), pinned: true })]);
    for (const b of s.blocks.filter((x) => x.title === "Deep work")) expect(b.end <= h(16) || b.start >= h(17)).toBe(true);
    expect(s.blocks.find((b) => b.kind === "free")).toMatchObject({ start: h(16), end: h(17), pinned: true });
  });
});

/** A finished task with an estimate and one focus session of `actual` minutes on it. */
async function finished(title: string, est: number, actual: number, extra: { goalId?: string } = {}) {
  const t = await createTask(db, { title, estMin: est, ...extra }, at("08:00", -5));
  const start = at("10:00", -3);
  await db.insert(modes).values({ kind: "focus", taskId: t.id, startedAt: start, endedAt: new Date(start.getTime() + actual * 60_000) });
  await db.update(tasks).set({ status: "done", completedAt: at("12:00", -3) }).where(eq(tasks.id, t.id));
}

describe("pace per type of work", () => {
  it("learns that writing runs long, plans writing with it and says so", async () => {
    for (const title of ["Write the blog post", "Draft the newsletter", "Write the essay"]) await finished(title, 30, 60);
    for (const title of ["Thing one", "Thing two", "Thing three"]) await finished(title, 30, 30);
    const [g] = await db.insert(goals).values({ title: "Launch" }).returning();
    await finished("Another thing", 30, 30, { goalId: g!.id });
    const pace = await learnedPace(db, NOW);
    expect(pace.multiplier).toBe(1);
    expect(pace.buckets?.find((b) => b.key === "type:writing")).toMatchObject({ multiplier: 1.6, samples: 3 }); // (3×2 + 2×1) / 5

    const post = await createTask(db, { title: "Write the launch post", estMin: 30 }, NOW);
    const other = await createTask(db, { title: "Sort the receipts", estMin: 30 }, NOW);
    await savePlan(db, "2026-12-16", { priorities: [{ taskId: post.id, title: post.title }, { taskId: other.id, title: other.title }, { title: "Write a thank-you note" }] });
    const s = await buildSchedule(db, await buildDayContext(db, NOW));
    const len = (t: string) => s.blocks.filter((b) => b.title === t).reduce((n, b) => n + b.end - b.start, 0);
    expect(len("Write the launch post")).toBe(60); // 30 × 1.6 = 48 → 60 on the grid
    expect(len("Sort the receipts")).toBe(30); // no bucket: the global pace
    expect(len("Write a thank-you note")).toBe(75); // free-text priority: 45 (default) × 1.6 = 72 → 75
    expect(s.pace.byType).toEqual([{ key: "type:writing", label: "writing", multiplier: 1.6, samples: 3, items: 2 }]);

    const ctx = await buildDayContext(db, NOW);
    await attachSchedule(db, ctx.plan!.id, s);
    expect(renderDay(await buildDayContext(db, NOW))).toMatch(/tasks take 1× their estimates, writing takes you 1.6× longer than you estimate/);
  });
});

describe("learned rhythm", () => {
  /** Deep work 09:00–18:00 in 15-minute slots on the last 10 weekdays, idle 13:00–13:45. */
  async function trackedWeekdays() {
    for (let back = 1; back <= 14; back++) {
      const midnight = at("00:00").getTime() - back * 86_400_000; // local midnight, `back` days ago
      const dow = new Date(midnight + 12 * 3_600_000).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      const rows = [];
      for (let m = 9 * 60; m < 18 * 60; m += 15) {
        if (m >= 13 * 60 && m < 13 * 60 + 45) continue;
        const start = new Date(midnight + m * 60_000);
        rows.push({ start, end: new Date(start.getTime() + 15 * 60_000), seconds: 800, source: "mac" as const, category: "deep_work" });
      }
      await db.insert(activityBlocks).values(rows);
    }
  }
  const work = async (n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push((await createTask(db, { title: `Project block ${i + 1}`, estMin: 120 }, NOW)).id);
    await savePlan(db, "2026-12-16", { priorities: [], queue: ids.map((id, i) => ({ taskId: id, title: `Project block ${i + 1}` })) });
  };

  it("uses the old defaults with no data", async () => {
    await work(1);
    const s = await buildSchedule(db, await buildDayContext(db, NOW));
    expect(s.rhythm).toEqual({ lunch: { start: 12 * 60 + 30, minutes: 45, source: "default" }, workEnd: { minute: 22 * 60 + 30, source: "default" } });
    expect(s.blocks.find((b) => b.kind === "lunch")).toMatchObject({ start: 12 * 60 + 30, end: 13 * 60 + 15 });
  });

  it("learns lunch and the end of the working day from weekday activity, and settings beat it", async () => {
    await trackedWeekdays();
    await work(6);
    const r = await learnedRhythm(db, (await buildDayContext(db, NOW)).profile, NOW);
    expect(r.learned.lunch).toMatchObject({ start: 13 * 60, minutes: 45, days: 10, source: "activity" });
    expect(r.learned.workEnd).toEqual({ minute: 18 * 60, days: 10 });

    const s = await buildSchedule(db, await buildDayContext(db, NOW));
    expect(s.rhythm).toEqual({ lunch: { start: 13 * 60, minutes: 45, source: "activity" }, workEnd: { minute: 18 * 60, source: "activity" } });
    expect(s.blocks.find((b) => b.kind === "lunch")).toMatchObject({ start: 13 * 60, end: 13 * 60 + 45 });
    expect(Math.max(...s.blocks.map((b) => b.end))).toBeLessThanOrEqual(18 * 60);
    expect(s.unscheduled.length).toBeGreaterThan(0); // 12 hours of work don't fit before 18:00

    await updateProfile(db, { settings: { lunchStart: "12:00", lunchMinutes: 30, workEndTime: "20:00" } });
    const o = await buildSchedule(db, await buildDayContext(db, NOW));
    expect(o.rhythm).toEqual({ lunch: { start: 12 * 60, minutes: 30, source: "override" }, workEnd: { minute: 20 * 60, source: "override" } });
    expect(o.blocks.find((b) => b.kind === "lunch")).toMatchObject({ start: 12 * 60, end: 12 * 60 + 30 });
    expect(Math.max(...o.blocks.map((b) => b.end))).toBeGreaterThan(18 * 60);

    await updateProfile(db, { settings: { lunchStart: null, lunchMinutes: null, workEndTime: null } });
    const ctx = await buildDayContext(db, NOW);
    expect((await buildSchedule(db, ctx)).rhythm?.lunch?.source).toBe("activity");
    await attachSchedule(db, ctx.plan!.id, await buildSchedule(db, ctx));
    expect(renderDay(await buildDayContext(db, NOW))).toMatch(/lunch ~13:00 for 45 min \(learned\), work ends ~18:00 \(learned\)/);
  });

  it("learns lunch from recurring calendar lunches and doesn't double-book a lunch already on today's calendar", async () => {
    for (const back of [1, 2, 3]) {
      await db.insert(calendarEvents).values({ id: `cal:l${back}`, calendarId: "cal", summary: "Team lunch", start: at("12:00", -back), end: at("13:00", -back) });
    }
    const profile = (await buildDayContext(db, NOW)).profile;
    expect((await learnedRhythm(db, profile, NOW)).lunch).toMatchObject({ start: 12 * 60, minutes: 60, source: "calendar" });

    await db.insert(calendarEvents).values({ id: "cal:today", calendarId: "cal", summary: "Lunch with Sam", start: at("13:00"), end: at("14:00") });
    await work(1);
    const s = await buildSchedule(db, await buildDayContext(db, NOW));
    expect(s.blocks.some((b) => b.kind === "lunch")).toBe(false);
    expect(s.rhythm?.lunch).toBeNull();
  });
});
