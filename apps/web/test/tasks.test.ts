import { describe, expect, it } from "vitest";
import type { AgentTask, TaskStep, Timing } from "../src/lib/api.ts";
import {
  builderCanExpress,
  costText,
  durationText,
  emptyScheduleForm,
  formFromSchedule,
  monthlyCostText,
  nextRunsText,
  parseTaskEvent,
  reduceTaskList,
  ruleOf,
  runTimeText,
  runsPerMonth,
  taskDurationMs,
  tasksLineText,
  timingFromForm,
  timingText,
  upsertStep,
  validateScheduleForm,
  zonedIso,
} from "../src/lib/tasks.ts";

const TZ = "Asia/Kolkata"; // UTC+05:30, no DST
// Sat 2 Jan 2027, 18:00 in Kolkata.
const NOW = new Date("2027-01-02T12:30:00Z");

const rec = (rule: Extract<Timing, { kind: "recurring" }>["rule"], time = "20:00"): Timing => ({ kind: "recurring", rule, time });

describe("timingText", () => {
  it("names common recurring rules", () => {
    expect(timingText(rec({ type: "weekly", interval: 1, weekdays: [1, 2, 3, 4, 5] }), TZ)).toBe("Every weekday at 20:00");
    expect(timingText(rec({ type: "daily", interval: 1 }, "08:00"), TZ)).toBe("Every day at 08:00");
    expect(timingText(rec({ type: "daily", interval: 3 }, "08:00"), TZ)).toBe("Every 3 days at 08:00");
    expect(timingText(rec({ type: "weekly", interval: 1, weekdays: [1] }, "09:00"), TZ)).toBe("Every Monday at 09:00");
    expect(timingText(rec({ type: "weekly", interval: 1, weekdays: [5, 1, 3] }, "09:00"), TZ)).toBe("Every Mon, Wed and Fri at 09:00");
    expect(timingText(rec({ type: "weekly", interval: 1, weekdays: [0, 6] }), TZ)).toBe("Every weekend at 20:00");
    expect(timingText(rec({ type: "weekly", interval: 1, weekdays: [0, 1, 2, 3, 4, 5, 6] }), TZ)).toBe("Every day at 20:00");
    expect(timingText(rec({ type: "weekly", interval: 2, weekdays: [4] }), TZ)).toBe("Every 2 weeks on Thursday at 20:00");
    expect(timingText(rec({ type: "monthly", interval: 1, monthDay: 1 }, "09:00"), TZ)).toBe("Monthly on the 1st at 09:00");
    expect(timingText(rec({ type: "monthly", interval: 3, monthDay: 22 }, "09:00"), TZ)).toBe("Every 3 months on the 22nd at 09:00");
    expect(timingText(rec({ type: "monthly", interval: 1, monthDay: 11 }, "09:00"), TZ)).toBe("Monthly on the 11th at 09:00");
    expect(timingText(rec({ type: "monthly_last_day", interval: 1 }), TZ)).toBe("Monthly on the last day at 20:00");
    expect(timingText(rec({ type: "monthly_weekday", interval: 1, weekday: 4, weekOfMonth: 2 }), TZ)).toBe("Monthly on the 2nd Thursday at 20:00");
  });

  it("reads the compact string form of a rule too", () => {
    expect(timingText(rec("weekly:MO,TH/2", "09:00"), TZ)).toBe("Every 2 weeks on Mon and Thu at 09:00");
    expect(timingText(rec("weekdays", "08:00"), TZ)).toBe("Every weekday at 08:00");
    expect(timingText(rec("monthly:last"), TZ)).toBe("Monthly on the last day at 20:00");
    expect(timingText(rec("monthly:2TH"), TZ)).toBe("Monthly on the 2nd Thursday at 20:00");
    expect(timingText(rec("daily/3"), TZ)).toBe("Every 3 days at 20:00");
    expect(ruleOf("monthly:15")).toEqual({ type: "monthly", interval: 1, monthDay: 15 });
    expect(ruleOf("nonsense")).toEqual({ type: "daily", interval: 1 });
    expect(builderCanExpress(rec("weekly:MO,TH/2"))).toBe(false);
    expect(formFromSchedule({ name: "n", instruction: "i", tz: TZ, tier: "fast", reportOnlyChanges: false, timing: rec("weekly:MO,TH") }, NOW)).toMatchObject({ repeat: "weekly", weekdays: [1, 4] });
  });

  it("writes one-time runs in the schedule's timezone", () => {
    expect(timingText({ kind: "once", at: "2027-01-04T03:30:00Z" }, TZ, NOW)).toBe("Once on Mon 4 Jan, 09:00");
    expect(timingText({ kind: "once", at: "2027-01-04T03:30:00Z" }, "UTC", NOW)).toBe("Once on Mon 4 Jan, 03:30");
    expect(timingText({ kind: "once", at: "2028-03-01T03:30:00Z" }, TZ, NOW)).toBe("Once on Wed 1 Mar 2028, 09:00");
  });
});

describe("run times", () => {
  it("says today / tomorrow, else the day", () => {
    expect(runTimeText("2027-01-02T14:30:00Z", TZ, NOW)).toBe("Today, 20:00");
    expect(runTimeText("2027-01-03T02:30:00Z", TZ, NOW)).toBe("Tomorrow, 08:00");
    expect(runTimeText("2027-01-01T14:30:00Z", TZ, NOW)).toBe("Yesterday, 20:00");
    expect(runTimeText("2027-01-06T03:30:00Z", TZ, NOW)).toBe("Wed 6 Jan, 09:00");
  });
  it("lists at most three next runs", () => {
    const runs = ["2027-01-02T14:30:00Z", "2027-01-03T14:30:00Z", "2027-01-04T14:30:00Z", "2027-01-05T14:30:00Z"];
    expect(nextRunsText(runs, TZ, NOW)).toEqual(["Today, 20:00", "Tomorrow, 20:00", "Mon 4 Jan, 20:00"]);
  });
  it("turns local date + time into the right instant, across DST", () => {
    expect(zonedIso("2027-01-04", "09:00", TZ)).toBe("2027-01-04T03:30:00.000Z");
    expect(zonedIso("2027-07-01", "09:00", "Europe/London")).toBe("2027-07-01T08:00:00.000Z");
    expect(zonedIso("2027-01-15", "09:00", "Europe/London")).toBe("2027-01-15T09:00:00.000Z");
  });
});

describe("cost and duration", () => {
  it("formats monthly estimates", () => {
    expect(monthlyCostText(null)).toBeNull();
    expect(monthlyCostText(0)).toBe("$0/mo");
    expect(monthlyCostText(0.004)).toBe("<$0.01/mo");
    expect(monthlyCostText(0.42)).toBe("~$0.42/mo");
    expect(monthlyCostText(12.6)).toBe("~$13/mo");
  });
  it("formats run costs", () => {
    expect(costText(0)).toBe("$0.00");
    expect(costText(0.004)).toBe("<$0.01");
    expect(costText(0.034)).toBe("$0.03");
  });
  it("formats durations", () => {
    expect(durationText(850)).toBe("850 ms");
    expect(durationText(4200)).toBe("4.2 s");
    expect(durationText(4000)).toBe("4 s");
    expect(durationText(12_400)).toBe("12 s");
    expect(durationText(184_000)).toBe("3 min 4 s");
    expect(durationText(120_000)).toBe("2 min");
    expect(durationText(3_900_000)).toBe("1 h 5 min");
    expect(taskDurationMs({ startedAt: "2027-01-02T10:00:00Z", finishedAt: "2027-01-02T10:01:30Z" })).toBe(90_000);
    expect(taskDurationMs({ startedAt: "2027-01-02T10:00:00Z", finishedAt: null })).toBeNull();
  });
  it("estimates runs per month", () => {
    expect(Math.round(runsPerMonth(rec({ type: "weekly", interval: 1, weekdays: [1, 2, 3, 4, 5] })))).toBe(22);
    expect(Math.round(runsPerMonth(rec({ type: "daily", interval: 1 })))).toBe(30);
    expect(runsPerMonth({ kind: "once", at: "2027-01-04T03:30:00Z" })).toBe(1);
  });
});

const step = (label: string, status: TaskStep["status"], ms?: number): TaskStep => ({ label, status, ...(ms !== undefined && { ms }), at: "2027-01-02T12:00:00Z" });
const task = (o: Partial<AgentTask> = {}): AgentTask => ({
  id: "t1",
  title: "Check Hajiri",
  goal: "g",
  doneWhen: null,
  status: "working",
  origin: "chat",
  scheduleId: null,
  ownerQuote: "q",
  sourceMessageId: null,
  nowLine: null,
  steps: [],
  result: null,
  quiet: false,
  error: null,
  costUsd: 0,
  startedAt: null,
  finishedAt: null,
  createdAt: "2027-01-02T12:00:00Z",
  updatedAt: "2027-01-02T12:00:00Z",
  ...o,
});

describe("step reducer", () => {
  it("replaces the running step with the same label, else appends", () => {
    let s = upsertStep([], step("Open Hajiri", "running"));
    s = upsertStep(s, step("Open Hajiri", "ok", 1200));
    s = upsertStep(s, step("Read attendance", "running"));
    expect(s).toEqual([step("Open Hajiri", "ok", 1200), step("Read attendance", "running")]);
    // A second run of the same label after it finished is a new step.
    s = upsertStep(s, step("Open Hajiri", "running"));
    expect(s).toHaveLength(3);
  });
  it("caps the list", () => {
    let s: TaskStep[] = [];
    for (let i = 0; i < 60; i++) s = upsertStep(s, step(`s${i}`, "ok"));
    expect(s).toHaveLength(50);
    expect(s[0]!.label).toBe("s10");
  });
});

describe("reduceTaskList", () => {
  it("applies steps, now lines and results to the open list", () => {
    let list = [task()];
    list = reduceTaskList(list, { taskId: "t1", kind: "step", step: step("Open", "running") }, "open")!;
    list = reduceTaskList(list, { taskId: "t1", kind: "now", text: "Checking Hajiri attendance" }, "open")!;
    list = reduceTaskList(list, { taskId: "t1", kind: "step", step: step("Open", "ok", 900) }, "open")!;
    list = reduceTaskList(list, { taskId: "t1", kind: "result", text: "All good" }, "open")!;
    expect(list[0]).toMatchObject({ nowLine: "Checking Hajiri attendance", result: "All good", steps: [step("Open", "ok", 900)] });
  });
  it("moves a task between open and finished on a status snapshot", () => {
    const done = task({ status: "done", result: "ok" });
    expect(reduceTaskList([task()], { taskId: "t1", kind: "status", task: done }, "open")).toEqual([]);
    expect(reduceTaskList([], { taskId: "t1", kind: "status", task: done }, "finished")).toEqual([done]);
    const started = task({ id: "t2" });
    expect(reduceTaskList([task()], { taskId: "t2", kind: "status", task: started }, "open")!.map((t) => t.id)).toEqual(["t2", "t1"]);
  });
  it("asks for a refetch when the open list doesn't know the task", () => {
    expect(reduceTaskList([], { taskId: "tx", kind: "step", step: step("a", "running") }, "open")).toBeNull();
    expect(reduceTaskList([], { taskId: "tx", kind: "step", step: step("a", "running") }, "finished")).toEqual([]);
  });
  it("keeps a schedule's runs to that schedule", () => {
    const run = task({ id: "r1", scheduleId: "s1" });
    expect(reduceTaskList([], { taskId: "r1", kind: "status", task: run }, { scheduleId: "s1" })).toEqual([run]);
    expect(reduceTaskList([], { taskId: "r1", kind: "status", task: run }, { scheduleId: "s2" })).toEqual([]);
  });
  it("parses SSE payloads defensively", () => {
    expect(parseTaskEvent('{"taskId":"t1","kind":"now","text":"x"}')).toEqual({ taskId: "t1", kind: "now", text: "x" });
    expect(parseTaskEvent('{"kind":"now"}')).toBeNull();
    expect(parseTaskEvent('{"taskId":"t1","kind":"other"}')).toBeNull();
    expect(parseTaskEvent("not json")).toBeNull();
  });
});

describe("tasksLineText", () => {
  it("counts tasks and names what the lead one is doing", () => {
    expect(tasksLineText([])).toBeNull();
    expect(tasksLineText([task({ nowLine: "Checking Hajiri attendance" })])).toBe("1 task running · Checking Hajiri attendance");
    expect(tasksLineText([task({ status: "queued", id: "q" }), task({ nowLine: "Checking Hajiri attendance" })])).toBe("2 tasks running · Checking Hajiri attendance");
  });
  it("puts a task that needs approval first", () => {
    const line = tasksLineText([task({ nowLine: "Reading" }), task({ id: "a", title: "Hold the flight", status: "waiting_approval" })]);
    expect(line).toBe("2 tasks running · Hold the flight needs approval");
    const two = tasksLineText([task({ id: "a", title: "A", status: "waiting_approval" }), task({ id: "b", title: "B", status: "waiting_approval" })]);
    expect(two).toBe("2 tasks running · A needs approval · 2 need approval");
  });
});

describe("schedule form", () => {
  const base = { ...emptyScheduleForm(TZ, NOW), name: "Attendance", instruction: "Check Hajiri and tell me which classes to attend" };
  it("builds timings", () => {
    expect(timingFromForm({ ...base, repeat: "weekdays", time: "20:00" }, TZ)).toEqual(rec({ type: "weekly", interval: 1, weekdays: [1, 2, 3, 4, 5] }));
    expect(timingFromForm({ ...base, repeat: "weekly", weekdays: [4, 1, 1] }, TZ)).toEqual(rec({ type: "weekly", interval: 1, weekdays: [1, 4] }, "09:00"));
    expect(timingFromForm({ ...base, repeat: "monthly", monthDay: "last" }, TZ)).toEqual(rec({ type: "monthly_last_day", interval: 1 }, "09:00"));
    expect(timingFromForm({ ...base, kind: "once", date: "2027-01-04", time: "09:00" }, TZ)).toEqual({ kind: "once", at: "2027-01-04T03:30:00.000Z" });
  });
  it("round-trips a saved schedule", () => {
    const s = { name: "n", instruction: "i", tz: TZ, tier: "main" as const, reportOnlyChanges: true };
    expect(formFromSchedule({ ...s, timing: { kind: "once", at: "2027-01-04T03:30:00Z" } }, NOW)).toMatchObject({ kind: "once", date: "2027-01-04", time: "09:00", tier: "main", reportOnlyChanges: true });
    expect(formFromSchedule({ ...s, timing: rec({ type: "weekly", interval: 1, weekdays: [5, 4, 3, 2, 1] }) }, NOW)).toMatchObject({ repeat: "weekdays", time: "20:00" });
    expect(formFromSchedule({ ...s, timing: rec({ type: "weekly", interval: 1, weekdays: [1, 4] }) }, NOW)).toMatchObject({ repeat: "weekly", weekdays: [1, 4] });
    expect(formFromSchedule({ ...s, timing: rec({ type: "monthly", interval: 1, monthDay: 15 }) }, NOW)).toMatchObject({ repeat: "monthly", monthDay: 15 });
    expect(builderCanExpress(rec({ type: "daily", interval: 2 }))).toBe(false);
    expect(builderCanExpress(rec({ type: "monthly_weekday", interval: 1, weekday: 4, weekOfMonth: 2 }))).toBe(false);
    expect(builderCanExpress(rec({ type: "daily", interval: 1 }))).toBe(true);
  });
  it("validates with clear messages", () => {
    expect(validateScheduleForm(base, TZ, NOW)).toEqual({});
    const e = validateScheduleForm({ ...base, name: " ", instruction: "hi" }, TZ, NOW);
    expect(e.name).toMatch(/short name/);
    expect(e.instruction).toMatch(/more detail/);
    expect(validateScheduleForm({ ...base, repeat: "weekly", weekdays: [] }, TZ, NOW).weekdays).toBe("Pick at least one day.");
    expect(validateScheduleForm({ ...base, kind: "once", date: "2027-01-02", time: "17:00" }, TZ, NOW).date).toMatch(/already passed/);
    expect(validateScheduleForm({ ...base, kind: "once", date: "2027-01-02", time: "19:00" }, TZ, NOW)).toEqual({});
    expect(validateScheduleForm({ ...base, time: "" }, TZ, NOW).time).toBe("Pick a time.");
  });
});
