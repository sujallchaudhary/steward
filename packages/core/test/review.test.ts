import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DB,
  addLearningItem,
  completeTask,
  computeWeekMetrics,
  createGoal,
  createTask,
  createTrack,
  currentWeekPriorities,
  endMode,
  ingestBlocks,
  listInsights,
  nudges,
  proposeInsight,
  renderWeek,
  respondInsight,
  saveWeeklyPlan,
  setMode,
  updateProfile,
  weekStartOf,
} from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const TZ = "Asia/Kolkata";
const at = (s: string) => new Date(`${s}+05:30`);
// Week of Mon 14 Dec 2026 – Sun 20 Dec 2026; "now" is Sunday evening.
const NOW = at("2026-12-20T18:00:00");

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: TZ, settings: { weekStartsOn: 1 } });
});
afterAll(() => close());

describe("week boundaries", () => {
  it("finds the week start for Monday- and Sunday-start weeks", () => {
    expect(weekStartOf("2026-12-20", 1)).toBe("2026-12-14"); // Sunday → previous Monday
    expect(weekStartOf("2026-12-14", 1)).toBe("2026-12-14");
    expect(weekStartOf("2026-12-16", 0)).toBe("2026-12-13");
  });
});

describe("computeWeekMetrics", () => {
  it("measures promises, goal focus time (attributed via task and learning item), leisure peaks and nudges", async () => {
    const fit = await createGoal(db, { title: "Run a 10k", weeklyTargetMin: 180 });
    const rust = await createGoal(db, { title: "Learn Rust" });

    // Promises: one on time, one late, one missed.
    const a = await createTask(db, { title: "Send deck to Priya", kind: "commitment", person: "Priya", dueAt: at("2026-12-15T17:00:00") }, at("2026-12-14T09:00:00"));
    await completeTask(db, a.id, at("2026-12-15T12:00:00"));
    const b = await createTask(db, { title: "Review Arjun's PR", kind: "commitment", dueAt: at("2026-12-16T12:00:00") }, at("2026-12-14T09:00:00"));
    await completeTask(db, b.id, at("2026-12-17T10:00:00"));
    await createTask(db, { title: "Call the bank", kind: "commitment", dueAt: at("2026-12-18T12:00:00") }, at("2026-12-14T09:00:00"));

    // Focus: 45 min on a run task (goal via task), 30 min on a learning item (goal via track).
    const run = await createTask(db, { title: "Easy 5k", goalId: fit.id }, at("2026-12-14T06:00:00"));
    await setMode(db, "focus", { until: at("2026-12-15T07:45:00"), taskId: run.id }, at("2026-12-15T07:00:00"));
    await endMode(db, at("2026-12-15T07:45:00"));
    const track = await createTrack(db, { title: "Rust", goalId: rust.id, milestones: ["Ownership"] });
    const { item } = await addLearningItem(db, { title: "Rust book ch4", type: "article", trackId: track.id }, at("2026-12-14T08:00:00"));
    await setMode(db, "focus", { until: at("2026-12-16T21:30:00"), learningItemId: item.id }, at("2026-12-16T21:00:00"));
    await endMode(db, at("2026-12-16T21:30:00"));

    // Unplanned leisure at 22:00 on two days.
    const leisure = (day: string) => ({ start: at(`${day}T22:00:00`).toISOString(), end: at(`${day}T22:15:00`).toISOString(), seconds: 900, source: "ios" as const, app: "com.burbn.instagram" });
    await ingestBlocks(db, [leisure("2026-12-15"), leisure("2026-12-17")]);

    // Nudges: two drift, one accepted.
    await db.insert(nudges).values([
      { type: "drift", message: "x", sentAt: at("2026-12-15T15:00:00"), response: "accepted" },
      { type: "drift", message: "y", sentAt: at("2026-12-17T15:00:00"), response: "dismissed" },
      { type: "ritual", message: "brief", sentAt: at("2026-12-15T08:00:00") },
    ]);

    const m = await computeWeekMetrics(db, "2026-12-14", NOW);
    expect(m.days).toHaveLength(7);
    expect(m.commitments.keptOnTime).toBe(1);
    expect(m.commitments.late).toBe(1);
    expect(m.commitments.missed.map((x) => x.title)).toEqual(["Call the bank"]);
    expect(m.goals.find((g) => g.title === "Run a 10k")?.focusMinutes).toBe(45);
    expect(m.goals.find((g) => g.title === "Learn Rust")?.focusMinutes).toBe(30);
    expect(m.leisureByHour[22]).toBe(30);
    expect(m.nudges).toEqual([{ type: "drift", sent: 2, accepted: 1, snoozed: 0, dismissed: 1, ignored: 0 }]);
    const text = renderWeek(m);
    expect(text).toContain("Promises: 1 kept on time, 1 late, 1 missed (Call the bank)");
    expect(text).toContain("22:00 (30m)");
    expect(text).toContain("Run a 10k: 45m of 3h00");
  });
});

describe("insights and weekly priorities", () => {
  it("only confirmed insights count; retiring ends them", async () => {
    const i = await proposeInsight(db, { text: "Drift peaks around 22:00", evidence: "30m at 22:00 on 2 days" });
    expect((await listInsights(db, ["confirmed"])).length).toBe(0);
    await respondInsight(db, i.id, "confirm");
    expect((await listInsights(db, ["confirmed"])).map((x) => x.text)).toEqual(["Drift peaks around 22:00"]);
    await respondInsight(db, i.id, "retire");
    expect((await listInsights(db, ["confirmed"])).length).toBe(0);
  });

  it("this week's priorities are only the accepted ones", async () => {
    await saveWeeklyPlan(db, "2026-12-21", { priorities: [{ title: "Ship v1" }], accepted: false });
    expect(await currentWeekPriorities(db, at("2026-12-22T09:00:00"))).toEqual([]);
    await saveWeeklyPlan(db, "2026-12-21", { priorities: [{ title: "Ship v1" }], accepted: true });
    expect((await currentWeekPriorities(db, at("2026-12-22T09:00:00"))).map((p) => p.title)).toEqual(["Ship v1"]);
  });
});
