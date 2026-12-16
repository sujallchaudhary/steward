import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../src/testing.ts";
import type { DB } from "../src/db/client.ts";
import { activityBlocks, dayPlans, modes, tasks } from "../src/db/schema.ts";
import { updateProfile } from "../src/services/profile.ts";
import { createTask } from "../src/services/tasks.ts";
import { savePlan } from "../src/services/plans.ts";
import { buildDayContext } from "../src/services/today.ts";
import { detectMatters } from "../src/services/detectors.ts";
import { attachSchedule, buildSchedule, energyProfile, learnedPace, nowAndNext, plannedMinutes, reshuffleIfSlipped } from "../src/services/schedule.ts";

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
