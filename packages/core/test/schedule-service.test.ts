import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../src/testing.ts";
import type { DB } from "../src/db/client.ts";
import { activityBlocks, dayPlans, modes, schedulePins, tasks } from "../src/db/schema.ts";
import { updateProfile } from "../src/services/profile.ts";
import { createTask } from "../src/services/tasks.ts";
import { savePlan } from "../src/services/plans.ts";
import { buildDayContext } from "../src/services/today.ts";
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
