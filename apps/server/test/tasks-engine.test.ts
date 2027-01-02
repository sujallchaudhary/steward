import { type AgentTask, type DB, RESTARTED_ERROR, agentTasks, createAgentTask, createSchedule, getAgentTask, getSchedule, recordUsage, schedules, setAgentTaskStatus, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../src/events.ts";
import { createTaskBudget } from "../src/tasks/budget.ts";
import { TASK_RUN_CAP_USD, TASK_RUN_FLOOR_USD, type TaskEvent, TaskEngine } from "../src/tasks/engine.ts";
import { RUNNER_MISSING, type TaskRunInput, type TaskRunOutput, type TaskRunner, stubRunner } from "../src/tasks/runner.ts";

let db: DB;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "UTC" });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(agentTasks);
  await db.delete(schedules);
});

const until = async (cond: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(opts: { runner?: TaskRunner; reserve?: boolean; clock?: { now: Date } } = {}) {
  const clock = opts.clock ?? { now: new Date("2027-01-04T08:00:00Z") };
  const bus = new EventBus();
  const events: TaskEvent[] = [];
  const topics: string[] = [];
  bus.subscribeEvents((name, data) => name === "task" && events.push(data as TaskEvent));
  bus.subscribe((t) => topics.push(t));
  const deliver = vi.fn(async (_task: AgentTask, _text: string) => {});
  const raise = vi.fn(async () => "sent");
  const resolve = vi.fn();
  const reserve = vi.fn(async () => opts.reserve ?? true);
  const settle = vi.fn();
  const engine = new TaskEngine({
    db,
    runner: opts.runner ?? (async () => ({ result: "ok", quiet: false, costUsd: 0.01 })),
    budget: { reserve, settle },
    deliver,
    alerts: { raise, resolve },
    bus,
    now: () => clock.now,
  });
  return { engine, events, topics, deliver, raise, resolve, reserve, settle, clock };
}

const chatTask = (title = "Find flats") => ({ title, goal: `Do: ${title}`, origin: "chat" as const, ownerQuote: `please ${title}` });

describe("TaskEngine", () => {
  it("runs at most 2 at a time, in FIFO order", async () => {
    const started: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred<TaskRunOutput>>>();
    const runner: TaskRunner = (input) => {
      started.push(input.task.title);
      const d = deferred<TaskRunOutput>();
      gates.set(input.task.title, d);
      return d.promise;
    };
    const { engine } = setup({ runner });
    const a = await engine.launch(chatTask("A"));
    await engine.launch(chatTask("B"));
    const c = await engine.launch(chatTask("C"));
    await until(() => started.length === 2);
    expect(started).toEqual(["A", "B"]);
    expect((await getAgentTask(db, c.id)).status).toBe("queued");
    expect(engine.stats()).toEqual({ running: 2, queued: 1 });
    gates.get("A")!.resolve({ result: "done A", quiet: false, costUsd: 0 });
    await until(() => started.length === 3);
    expect(started).toEqual(["A", "B", "C"]);
    expect((await getAgentTask(db, a.id)).status).toBe("done");
    gates.get("B")!.resolve({ result: null, quiet: true, costUsd: 0 });
    gates.get("C")!.resolve({ result: "done C", quiet: false, costUsd: 0 });
    await engine.idle();
  });

  it("Stop aborts a running task; its late answer can't overwrite 'stopped'", async () => {
    let signal: AbortSignal | undefined;
    const runner: TaskRunner = (input) => {
      signal = input.signal;
      return new Promise((resolve) => input.signal.addEventListener("abort", () => resolve({ result: "too late", quiet: false, costUsd: 0.03 })));
    };
    const { engine, deliver, settle } = setup({ runner });
    const t = await engine.launch(chatTask());
    await until(async () => (await getAgentTask(db, t.id)).status === "working");
    const stopped = await engine.stop(t.id.slice(0, 8));
    expect(stopped.status).toBe("stopped");
    expect(signal?.aborted).toBe(true);
    await engine.idle();
    const after = await getAgentTask(db, t.id);
    expect(after.status).toBe("stopped");
    expect(after.result).toBeNull();
    expect(after.costUsd).toBeCloseTo(0.03);
    expect(deliver).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledWith(TASK_RUN_CAP_USD.main, 0.03, { proactive: false });
  });

  it("starts with what's left of the budget when the full cap doesn't fit, and fails only below the floor", async () => {
    const seen: TaskRunInput[] = [];
    const runner = vi.fn<TaskRunner>(async (i) => (seen.push(i), { result: "done", quiet: false, costUsd: 0.01 }));
    let left = 0.12; // what the budget can still give
    const reserve = vi.fn(async (want: number) => want <= left);
    const engine = new TaskEngine({ db, runner, budget: { reserve }, deliver: async () => {} });
    const a = await engine.launch(chatTask("fits partly"));
    await engine.idle();
    expect((await getAgentTask(db, a.id)).status).toBe("done");
    expect(seen[0]!.maxCostUsd).toBeLessThanOrEqual(0.12);
    expect(seen[0]!.maxCostUsd).toBeGreaterThanOrEqual(TASK_RUN_FLOOR_USD);
    expect(reserve.mock.calls[0]![0]).toBe(TASK_RUN_CAP_USD.main);

    left = 0.03;
    const b = await engine.launch(chatTask("too little left"));
    await engine.idle();
    const failed = await getAgentTask(db, b.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/Over budget/);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("doesn't start runs while the budget is paused (a ChatGPT plan's usage limit), and says why", async () => {
    const runner = vi.fn<TaskRunner>(async () => ({ result: "done", quiet: false, costUsd: 0 }));
    let paused: string | null = "Usage limit reached · Manage usage: https://chatgpt.com/settings/usage.";
    const reserve = vi.fn(async () => true);
    const engine = new TaskEngine({ db, runner, budget: { reserve, paused: () => paused }, deliver: async () => {} });
    const t = await engine.launch(chatTask("while limited"));
    await engine.idle();
    const failed = await getAgentTask(db, t.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/Usage limit reached · Manage usage/);
    expect(runner).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    paused = null;
    const ok = await engine.launch(chatTask("after"));
    await engine.idle();
    expect((await getAgentTask(db, ok.id)).status).toBe("done");
  });

  it("Stop on a queued task removes it before it runs", async () => {
    const gate = deferred<TaskRunOutput>();
    const runner = vi.fn<TaskRunner>(() => gate.promise);
    const engine = new TaskEngine({ db, runner, budget: { reserve: async () => true }, deliver: async () => {}, concurrency: 1 });
    await engine.launch(chatTask("first"));
    const second = await engine.launch(chatTask("second"));
    expect((await engine.stop(second.id)).status).toBe("stopped");
    gate.resolve({ result: "x", quiet: false, costUsd: 0 });
    await engine.idle();
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("recover() fails tasks a crash left open, without running them", async () => {
    const runner = vi.fn<TaskRunner>(async () => ({ result: "x", quiet: false, costUsd: 0 }));
    const { engine, events } = setup({ runner });
    const a = await createAgentTask(db, new Date(), chatTask("A"));
    const b = await createAgentTask(db, new Date(), chatTask("B"));
    await setAgentTaskStatus(db, new Date(), b.id, "working");
    const failed = await engine.recover();
    expect(failed).toHaveLength(2);
    for (const id of [a.id, b.id]) expect(await getAgentTask(db, id)).toMatchObject({ status: "failed", error: RESTARTED_ERROR });
    expect(runner).not.toHaveBeenCalled();
    expect(events.filter((e) => e.kind === "status")).toHaveLength(2);
  });

  it("a refused budget fails the task clearly and doesn't count against the schedule", async () => {
    const runner = vi.fn<TaskRunner>(async () => ({ result: "x", quiet: false, costUsd: 0 }));
    const { engine, clock, reserve, deliver } = setup({ runner, reserve: false });
    const s = await createSchedule(db, clock.now, { name: "Attendance", instruction: "check", ownerQuote: "q", timing: { kind: "recurring", rule: "daily", time: "09:00" }, tier: "fast" });
    clock.now = new Date("2027-01-04T09:00:20Z");
    expect((await engine.tick()).started).toBe(1);
    await engine.idle();
    expect(reserve).toHaveBeenCalledWith(TASK_RUN_CAP_USD.fast, { proactive: true });
    const [task] = await db.select().from(agentTasks);
    expect(task).toMatchObject({ status: "failed", scheduleId: s.id });
    expect(task!.error).toMatch(/Over budget: .*background allowance/);
    expect(runner).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect((await getSchedule(db, s.id)).consecutiveFailures).toBe(0);
  });

  it("delivers results with the name; quiet runs deliver nothing; the baseline follows non-quiet results", async () => {
    const outputs: TaskRunOutput[] = [
      { result: "Attendance 82%", quiet: false, costUsd: 0.02 },
      { result: null, quiet: true, costUsd: 0.01 },
    ];
    const seen: TaskRunInput[] = [];
    const runner: TaskRunner = async (input) => (seen.push(input), outputs.shift()!);
    const { engine, clock, deliver } = setup({ runner });
    const s = await createSchedule(db, clock.now, { name: "Attendance", instruction: "check", ownerQuote: "q", timing: { kind: "recurring", rule: "daily", time: "09:00" }, reportOnlyChanges: true });

    clock.now = new Date("2027-01-04T09:00:05Z");
    await engine.tick();
    await engine.idle();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]![1]).toBe("🔁 Attendance\n\nAttendance 82%");
    expect(seen[0]!.proactive).toBe(true);
    expect(seen[0]!.schedule?.id).toBe(s.id);
    expect((await getSchedule(db, s.id)).baseline).toBe("Attendance 82%");

    clock.now = new Date("2027-01-05T09:00:05Z");
    await engine.tick();
    await engine.idle();
    expect(deliver).toHaveBeenCalledTimes(1); // quiet: nothing sent
    const after = await getSchedule(db, s.id);
    expect(after.baseline).toBe("Attendance 82%");
    expect(seen[1]!.schedule?.baseline).toBe("Attendance 82%");
    const runs = await db.select().from(agentTasks);
    expect(runs.find((r) => r.quiet)).toMatchObject({ status: "done", result: null });
  });

  it("owner-started tasks report back, failures included; the stub runner fails clearly", async () => {
    const { engine, deliver } = setup({ runner: stubRunner });
    const t = await engine.launch(chatTask("Compare plans"));
    await engine.idle();
    expect(await getAgentTask(db, t.id)).toMatchObject({ status: "failed", error: RUNNER_MISSING, costUsd: 0 });
    expect(deliver.mock.calls[0]![1]).toBe(`📋 Compare plans\n\nI couldn't finish this: ${RUNNER_MISSING}`);

    const ok = setup({ runner: async () => ({ result: "Plan B is cheaper", quiet: false, costUsd: 0.05 }) });
    const t2 = await ok.engine.launch(chatTask("Compare plans"));
    await ok.engine.idle();
    expect(ok.deliver.mock.calls[0]![1]).toBe("📋 Compare plans\n\nPlan B is cheaper");
    expect(await getAgentTask(db, t2.id)).toMatchObject({ status: "done", result: "Plan B is cheaper", costUsd: 0.05 });
  });

  it("3 failed scheduled runs in a row pause the schedule and raise one alert; a success resets the count", async () => {
    const outputs: TaskRunOutput[] = [
      { result: null, quiet: false, costUsd: 0, error: "site down" },
      { result: null, quiet: false, costUsd: 0, error: "site down" },
      { result: "fine", quiet: false, costUsd: 0 },
      { result: null, quiet: false, costUsd: 0, error: "site down" },
      { result: null, quiet: false, costUsd: 0, error: "site down" },
      { result: null, quiet: false, costUsd: 0, error: "login expired" },
    ];
    const { engine, clock, raise, deliver } = setup({ runner: async () => outputs.shift()! });
    const s = await createSchedule(db, clock.now, { name: "Attendance", instruction: "check", ownerQuote: "q", timing: { kind: "recurring", rule: "daily", time: "09:00" } });
    for (let day = 4; day <= 9; day++) {
      clock.now = new Date(`2027-01-0${day}T09:00:05Z`);
      await engine.tick();
      await engine.idle();
      if (day === 6) expect((await getSchedule(db, s.id)).consecutiveFailures).toBe(0);
      if (day < 9) expect(raise).not.toHaveBeenCalled();
    }
    const after = await getSchedule(db, s.id);
    expect(after.active).toBe(false);
    expect(after.pausedReason).toMatch(/login expired/);
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise).toHaveBeenCalledWith(expect.objectContaining({ key: `schedule:${s.id}`, kind: "job" }));
    // Paused: the next day's tick runs nothing.
    clock.now = new Date("2027-01-10T09:00:05Z");
    expect((await engine.tick()).started).toBe(0);
    // Scheduled failures are not messaged one by one (only the success was).
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("a one-time schedule runs once and goes inactive", async () => {
    const runner = vi.fn<TaskRunner>(async () => ({ result: "Reminder sent", quiet: false, costUsd: 0 }));
    const { engine, clock } = setup({ runner });
    const s = await createSchedule(db, clock.now, { name: "Check tickets", instruction: "check", ownerQuote: "q", timing: { kind: "once", at: "2027-01-04T12:00" } });
    clock.now = new Date("2027-01-04T12:00:30Z");
    await engine.tick();
    await engine.idle();
    clock.now = new Date("2027-01-05T12:00:30Z");
    await engine.tick();
    await engine.idle();
    expect(runner).toHaveBeenCalledTimes(1);
    expect(await getSchedule(db, s.id)).toMatchObject({ active: false, nextRunAt: null });
  });

  it("Run now is owner-started and refuses a second run while one is going", async () => {
    const gate = deferred<TaskRunOutput>();
    const seen: TaskRunInput[] = [];
    const { engine, clock, reserve } = setup({ runner: (i) => (seen.push(i), gate.promise) });
    const s = await createSchedule(db, clock.now, { name: "Attendance", instruction: "check", ownerQuote: "q", timing: { kind: "recurring", rule: "daily", time: "09:00" } });
    const t = await engine.runScheduleNow(s.id);
    expect(t).toMatchObject({ origin: "schedule", scheduleId: s.id, status: "queued" });
    await expect(engine.runScheduleNow(s.id)).rejects.toThrow(/already running/);
    await until(() => seen.length === 1);
    expect(reserve).toHaveBeenCalledWith(TASK_RUN_CAP_USD.main, { proactive: false });
    gate.resolve({ result: "ok", quiet: false, costUsd: 0 });
    await engine.idle();
    expect(iso((await getSchedule(db, s.id)).nextRunAt)).toBe("2027-01-04T09:00:00.000Z"); // unchanged
  });

  it("pushes SSE task events and saves steps and the now line", async () => {
    const runner: TaskRunner = async (input) => {
      input.onNowLine("Checking Hajiri attendance");
      input.onStep({ label: "Open Hajiri", status: "running", at: "" });
      input.onStep({ label: "Open Hajiri", status: "ok", ms: 40, at: "" });
      return { result: "82%", quiet: false, costUsd: 0 };
    };
    const { engine, events, topics } = setup({ runner });
    const t = await engine.launch(chatTask("Attendance"));
    await engine.idle();
    const kinds = events.filter((e) => e.taskId === t.id).map((e) => e.kind);
    expect(kinds).toEqual(["status", "status", "now", "step", "step", "result"]);
    expect(events.find((e) => e.kind === "now")?.text).toBe("Checking Hajiri attendance");
    expect(events.at(-1)?.task?.status).toBe("done");
    expect(events.at(-1)?.text).toBe("82%");
    expect(topics).toContain("tasks");
    const saved = await getAgentTask(db, t.id);
    expect(saved.steps).toEqual([expect.objectContaining({ label: "Open Hajiri", status: "ok", ms: 40 })]);
    expect(saved.nowLine).toBeNull(); // cleared when it finished
  });
});

const iso = (d: Date | null) => d?.toISOString() ?? null;

describe("task budget", () => {
  it("reserves against the daily cap, and the background allowance for scheduled runs, holding parallel runs", async () => {
    const now = new Date("2027-01-04T10:00:00Z");
    const budget = createTaskBudget({ db, limits: () => ({ dailyBudgetUsd: 1, proactiveBudgetUsd: 0.3 }), now: () => now, proactiveRoutes: ["task_scheduled"] });
    expect(await budget.reserve(0.2, { proactive: true })).toBe(true);
    expect(await budget.reserve(0.2, { proactive: true })).toBe(false); // 0.2 held + 0.2 > 0.3
    expect(await budget.reserve(0.2, { proactive: false })).toBe(true); // owner-started: daily cap only
    budget.settle!(0.2, 0.05, { proactive: true });
    expect(await budget.reserve(0.2, { proactive: true })).toBe(true);
    budget.settle!(0.2, 0, { proactive: true });
    budget.settle!(0.2, 0, { proactive: false });
    await recordUsage(db, { route: "task_scheduled", model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.25, at: now });
    expect(await budget.reserve(0.1, { proactive: true })).toBe(false);
    await recordUsage(db, { route: "task", model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.7, at: now });
    expect(await budget.reserve(0.1, { proactive: false })).toBe(false); // 0.95 spent today
  });
});
