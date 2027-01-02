import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type DB,
  type Timing,
  FAILURE_PAUSE_AFTER,
  MISSED_ERROR,
  RESTARTED_ERROR,
  ScheduleError,
  advanceTiming,
  agentTasks,
  appendAgentTaskStep,
  archiveSchedule,
  claimDueSchedules,
  createAgentTask,
  createSchedule,
  failInterruptedAgentTasks,
  finishAgentTask,
  getSchedule,
  listAgentTasks,
  listSchedules,
  nextRunAfter,
  nextRuns,
  normalizeTiming,
  recordRunOutcome,
  schedules,
  setAgentTaskStatus,
  updateProfile,
  updateSchedule,
} from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

const iso = (d: Date | null) => d?.toISOString() ?? null;
const daily = (time: string): Timing => ({ kind: "recurring", rule: { type: "daily", interval: 1 }, time });

describe("nextRunAfter (pure)", () => {
  it("once: the instant while it is ahead, then null", () => {
    const t: Timing = { kind: "once", at: "2027-01-05T09:00:00.000Z" };
    expect(iso(nextRunAfter(t, "UTC", new Date("2027-01-05T08:59:00Z")))).toBe("2027-01-05T09:00:00.000Z");
    expect(nextRunAfter(t, "UTC", new Date("2027-01-05T09:00:00Z"))).toBeNull();
  });

  it("daily: today if the time is still ahead, else tomorrow, in the schedule's timezone", () => {
    const tz = "Asia/Kolkata"; // 09:00 IST = 03:30Z
    expect(iso(nextRunAfter(daily("09:00"), tz, new Date("2027-01-05T03:00:00Z")))).toBe("2027-01-05T03:30:00.000Z");
    expect(iso(nextRunAfter(daily("09:00"), tz, new Date("2027-01-05T03:30:00Z")))).toBe("2027-01-06T03:30:00.000Z");
  });

  it("weekdays: Friday after the time → Monday", () => {
    const t: Timing = { kind: "recurring", rule: { type: "weekly", interval: 1, weekdays: [1, 2, 3, 4, 5] }, time: "09:00" };
    // 2027-01-08 is a Friday.
    expect(iso(nextRunAfter(t, "UTC", new Date("2027-01-08T10:00:00Z")))).toBe("2027-01-11T09:00:00.000Z");
    expect(iso(nextRunAfter(t, "UTC", new Date("2027-01-08T08:00:00Z")))).toBe("2027-01-08T09:00:00.000Z");
  });

  it("weekly on chosen days, and every 2 weeks keeps its cadence from the last run", () => {
    const monThu: Timing = { kind: "recurring", rule: { type: "weekly", interval: 1, weekdays: [1, 4] }, time: "18:30" };
    // Wed 2027-01-06 → Thu 7th, then Mon 11th.
    expect(iso(nextRunAfter(monThu, "UTC", new Date("2027-01-06T12:00:00Z")))).toBe("2027-01-07T18:30:00.000Z");
    expect(iso(nextRunAfter(monThu, "UTC", new Date("2027-01-07T18:30:00Z")))).toBe("2027-01-11T18:30:00.000Z");
    const biweekly: Timing = { kind: "recurring", rule: { type: "weekly", interval: 2, weekdays: [1] }, time: "09:00" };
    const first = nextRunAfter(biweekly, "UTC", new Date("2027-01-06T12:00:00Z"))!;
    expect(iso(first)).toBe("2027-01-11T09:00:00.000Z");
    expect(iso(nextRunAfter(biweekly, "UTC", first))).toBe("2027-01-25T09:00:00.000Z");
  });

  it("monthly on the 31st clamps to the month's last day", () => {
    const t: Timing = { kind: "recurring", rule: { type: "monthly", interval: 1, monthDay: 31 }, time: "08:00" };
    expect(iso(nextRunAfter(t, "UTC", new Date("2027-02-01T00:00:00Z")))).toBe("2027-02-28T08:00:00.000Z");
    expect(iso(nextRunAfter(t, "UTC", new Date("2027-01-02T00:00:00Z")))).toBe("2027-01-31T08:00:00.000Z");
  });

  it("DST spring forward: 09:00 stays 09:00 local; a time that doesn't exist that day still runs once", () => {
    const tz = "America/New_York"; // DST starts Sun 2027-03-14
    const before = nextRunAfter(daily("09:00"), tz, new Date("2027-03-13T12:00:00Z"))!;
    expect(iso(before)).toBe("2027-03-13T14:00:00.000Z"); // EST, UTC-5
    const after = nextRunAfter(daily("09:00"), tz, before)!;
    expect(iso(after)).toBe("2027-03-14T13:00:00.000Z"); // EDT, UTC-4
    expect(iso(nextRunAfter(daily("09:00"), tz, after))).toBe("2027-03-15T13:00:00.000Z");

    const gap = daily("02:30"); // 02:30 doesn't exist on 2027-03-14
    const runs: Date[] = [];
    let cur = new Date("2027-03-12T12:00:00Z");
    for (let i = 0; i < 4; i++) runs.push((cur = nextRunAfter(gap, tz, cur)!));
    for (let i = 1; i < runs.length; i++) expect(runs[i]!.getTime()).toBeGreaterThan(runs[i - 1]!.getTime());
    const dayOf = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);
    expect(runs.map(dayOf)).toEqual(["2027-03-13", "2027-03-14", "2027-03-15", "2027-03-16"]);
    expect(iso(runs[2]!)).toBe("2027-03-15T06:30:00.000Z");
  });

  it("DST fall back: a repeated local hour still runs once that day", () => {
    const tz = "America/New_York"; // DST ends Sun 2027-11-07; 01:30 happens twice
    const first = nextRunAfter(daily("01:30"), tz, new Date("2027-11-06T12:00:00Z"))!;
    const next = nextRunAfter(daily("01:30"), tz, first)!;
    const dayOf = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);
    expect(dayOf(first)).toBe("2027-11-07");
    expect(dayOf(next)).toBe("2027-11-08");
    expect(iso(next)).toBe("2027-11-08T06:30:00.000Z");
  });

  it("advanceTiming skips occurrences that are already past", () => {
    const next = advanceTiming(daily("09:00"), "UTC", new Date("2027-01-01T09:00:00Z"), new Date("2027-01-04T10:00:00Z"));
    expect(iso(next)).toBe("2027-01-05T09:00:00.000Z");
  });

  it("normalizeTiming reads local times in the timezone and checks rules", () => {
    expect(normalizeTiming({ kind: "once", at: "2027-01-05T09:00" }, "Asia/Kolkata")).toEqual({ kind: "once", at: "2027-01-05T03:30:00.000Z" });
    expect(normalizeTiming({ kind: "recurring", rule: "weekly:MO,TH", time: "9:05" }, "UTC")).toEqual({
      kind: "recurring",
      rule: { type: "weekly", interval: 1, weekdays: [1, 4] },
      time: "09:05",
    });
    expect(() => normalizeTiming({ kind: "recurring", rule: { type: "weekly", interval: 1, weekdays: [] }, time: "09:00" }, "UTC")).toThrow(ScheduleError);
    expect(() => normalizeTiming({ kind: "recurring", rule: { type: "daily", interval: 1 }, time: "25:00" }, "UTC")).toThrow(ScheduleError);
    expect(() => normalizeTiming({ kind: "once", at: "2026-01-01T09:00" }, "UTC", new Date("2027-01-01T00:00:00Z"))).toThrow(/passed/);
  });
});

describe("schedules service", () => {
  let db: DB;
  let close: () => Promise<void>;
  const NOW = new Date("2027-01-04T08:00:00Z"); // Monday

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    await updateProfile(db, { timezone: "UTC" });
  });
  afterAll(() => close());
  beforeEach(async () => {
    await db.delete(agentTasks);
    await db.delete(schedules);
  });

  const make = (timing: unknown = daily("09:00"), extra: Partial<Parameters<typeof createSchedule>[2]> = {}) =>
    createSchedule(db, NOW, { name: "Attendance", instruction: "Check Hajiri attendance", ownerQuote: "check my attendance every day at 9", timing, ...extra });

  it("creates with the next run, the owner tz and a monthly estimate; lists the next 3 runs", async () => {
    const s = await make();
    expect(iso(s.nextRunAt)).toBe("2027-01-04T09:00:00.000Z");
    expect(s.tz).toBe("UTC");
    expect(s.estMonthlyUsd).toBeGreaterThan(0);
    expect(nextRuns(s).map(iso)).toEqual(["2027-01-04T09:00:00.000Z", "2027-01-05T09:00:00.000Z", "2027-01-06T09:00:00.000Z"]);
    expect((await listSchedules(db)).map((x) => x.id)).toEqual([s.id]);
  });

  it("claims a due run once, even when two ticks race", async () => {
    const s = await make();
    const at = new Date("2027-01-04T09:00:30Z");
    const [a, b] = await Promise.all([claimDueSchedules(db, at), claimDueSchedules(db, at)]);
    expect(a.runs.length + b.runs.length).toBe(1);
    const run = (a.runs[0] ?? b.runs[0])!;
    expect(iso(run.occurrence)).toBe("2027-01-04T09:00:00.000Z");
    expect(iso(run.schedule.nextRunAt)).toBe("2027-01-05T09:00:00.000Z");
    expect((await claimDueSchedules(db, at)).runs).toHaveLength(0);
    expect(iso((await getSchedule(db, s.id)).nextRunAt)).toBe("2027-01-05T09:00:00.000Z");
  });

  it("runs once within the 2 h grace after downtime; older occurrences become a missed task", async () => {
    const s = await make();
    // 1 h late: still runs (late), next run tomorrow.
    const late = await claimDueSchedules(db, new Date("2027-01-04T10:00:00Z"));
    expect(late.runs).toHaveLength(1);
    expect(late.runs[0]!.late).toBe(true);
    expect(late.missed).toHaveLength(0);
    // Off for a day and a half: tomorrow's 09:00 is >2 h late → missed, the next one is scheduled after now.
    const off = await claimDueSchedules(db, new Date("2027-01-05T20:00:00Z"));
    expect(off.runs).toHaveLength(0);
    expect(off.missed).toHaveLength(1);
    expect(off.missed[0]!.task).toMatchObject({ status: "failed", error: MISSED_ERROR, scheduleId: s.id, origin: "schedule" });
    const after = await getSchedule(db, s.id);
    expect(iso(after.nextRunAt)).toBe("2027-01-06T09:00:00.000Z");
    expect(after.consecutiveFailures).toBe(0);
  });

  it("one-time schedules go inactive once claimed", async () => {
    const s = await make({ kind: "once", at: "2027-01-04T12:00" });
    const { runs } = await claimDueSchedules(db, new Date("2027-01-04T12:00:10Z"));
    expect(runs).toHaveLength(1);
    const after = await getSchedule(db, s.id);
    expect(after.active).toBe(false);
    expect(after.nextRunAt).toBeNull();
    expect(nextRuns(after)).toEqual([]);
    expect((await claimDueSchedules(db, new Date("2027-01-04T12:05:00Z"))).runs).toHaveLength(0);
  });

  it("paused and archived schedules aren't claimed; resume resets failures and starts from now", async () => {
    const s = await make();
    await updateSchedule(db, NOW, s.id, { active: false });
    expect((await claimDueSchedules(db, new Date("2027-01-04T09:00:00Z"))).runs).toHaveLength(0);
    const resumed = await updateSchedule(db, new Date("2027-01-04T09:30:00Z"), s.id, { active: true });
    expect(resumed.pausedReason).toBeNull();
    expect(iso(resumed.nextRunAt)).toBe("2027-01-05T09:00:00.000Z");
    await archiveSchedule(db, NOW, s.id);
    expect((await claimDueSchedules(db, new Date("2027-01-05T09:00:00Z"))).runs).toHaveLength(0);
    expect(await listSchedules(db)).toHaveLength(0);
    await expect(updateSchedule(db, NOW, s.id, { name: "x" })).rejects.toThrow(/archived/);
  });

  const runTask = async (scheduleId: string, f: Parameters<typeof finishAgentTask>[3]) => {
    const t = await createAgentTask(db, NOW, { title: "Attendance", goal: "check", origin: "schedule", scheduleId, ownerQuote: "q" });
    return (await finishAgentTask(db, NOW, t.id, f))!;
  };

  it(`pauses after ${FAILURE_PAUSE_AFTER} failures in a row; a success resets the counter`, async () => {
    const s = await make();
    await recordRunOutcome(db, NOW, s.id, await runTask(s.id, { status: "failed", error: "boom" }));
    await recordRunOutcome(db, NOW, s.id, await runTask(s.id, { status: "failed", error: "boom" }));
    const ok = await recordRunOutcome(db, NOW, s.id, await runTask(s.id, { status: "done", result: "All fine" }));
    expect(ok.schedule.consecutiveFailures).toBe(0);
    let out;
    for (let i = 0; i < 3; i++) out = await recordRunOutcome(db, NOW, s.id, await runTask(s.id, { status: "failed", error: "site down" }));
    expect(out!.paused).toBe(true);
    expect(out!.schedule.active).toBe(false);
    expect(out!.schedule.pausedReason).toMatch(/3 failed runs in a row: site down/);
    // Already paused: no second "paused" transition.
    const again = await recordRunOutcome(db, NOW, s.id, await runTask(s.id, { status: "failed", error: "x" }));
    expect(again.paused).toBe(false);
  });

  it("failures that aren't the schedule's fault don't count", async () => {
    const s = await make();
    for (let i = 0; i < 4; i++) await recordRunOutcome(db, NOW, s.id, await runTask(s.id, { status: "failed", error: "budget" }), { countFailure: false });
    const after = await getSchedule(db, s.id);
    expect(after.consecutiveFailures).toBe(0);
    expect(after.active).toBe(true);
  });

  it("the baseline changes only on a non-quiet result", async () => {
    const s = await make(daily("09:00"), { reportOnlyChanges: true });
    await recordRunOutcome(db, NOW, s.id, await runTask(s.id, { status: "done", result: "82% attendance" }));
    expect((await getSchedule(db, s.id)).baseline).toBe("82% attendance");
    await recordRunOutcome(db, NOW, s.id, await runTask(s.id, { status: "done", result: null, quiet: true }));
    const after = await getSchedule(db, s.id);
    expect(after.baseline).toBe("82% attendance");
    expect(after.lastTaskId).not.toBeNull();
  });
});

describe("agent tasks service", () => {
  let db: DB;
  let close: () => Promise<void>;
  const NOW = new Date("2027-01-04T08:00:00Z");
  beforeAll(async () => ({ db, close } = await createTestDb()));
  afterAll(() => close());

  it("finished statuses are final; steps update in place and are capped", async () => {
    const t = await createAgentTask(db, NOW, { title: "Research", goal: "Find 3 flats", origin: "chat", ownerQuote: "find me flats" });
    expect(t.status).toBe("queued");
    const w = await setAgentTaskStatus(db, NOW, t.id, "working");
    expect(w?.startedAt?.toISOString()).toBe(NOW.toISOString());
    await appendAgentTaskStep(db, NOW, t.id, { label: "Searching", status: "running", at: NOW.toISOString() });
    const s = await appendAgentTaskStep(db, NOW, t.id, { label: "Searching", status: "ok", ms: 120, at: NOW.toISOString() });
    expect(s?.steps).toEqual([{ label: "Searching", status: "ok", ms: 120, at: NOW.toISOString() }]);
    for (let i = 0; i < 60; i++) await appendAgentTaskStep(db, NOW, t.id, { label: `step ${i}`, status: "ok", at: NOW.toISOString() });
    const capped = await listAgentTasks(db, { status: "open" });
    expect(capped[0]!.steps).toHaveLength(50);
    expect(capped[0]!.steps.at(-1)!.label).toBe("step 59");
    expect(await finishAgentTask(db, NOW, t.id, { status: "stopped" })).not.toBeNull();
    expect(await finishAgentTask(db, NOW, t.id, { status: "done", result: "late" })).toBeNull();
    expect(await setAgentTaskStatus(db, NOW, t.id, "working")).toBeNull();
  });

  it("crash recovery fails every open task and never re-runs it", async () => {
    const a = await createAgentTask(db, NOW, { title: "A", goal: "a", origin: "chat", ownerQuote: "q" });
    const b = await createAgentTask(db, NOW, { title: "B", goal: "b", origin: "manual", ownerQuote: "q" });
    await setAgentTaskStatus(db, NOW, b.id, "working");
    const failed = await failInterruptedAgentTasks(db, NOW);
    expect(failed.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
    expect(failed.every((t) => t.status === "failed" && t.error === RESTARTED_ERROR)).toBe(true);
    expect(await listAgentTasks(db, { status: "open" })).toHaveLength(0);
  });
});
