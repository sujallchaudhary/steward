/**
 * TaskEngine: runs background tasks outside the chat turn, and starts scheduled ones.
 *
 * - In-memory FIFO queue, at most `concurrency` (2) runs at a time; each run has an AbortController
 *   (Stop). The database is the record: a restart fails whatever was open (`recover`, never re-run).
 * - Before a run: reserve its worst case (`budget.reserve`). Scheduled runs count as background work;
 *   owner-started ones (chat, dashboard, "Run now") only against the daily cap. Refused = the task
 *   fails with a budget error, which doesn't count as a schedule failure.
 * - After a run: the result goes to the owner through `deliver` (recordingNotifier + the channel
 *   router, wired in index.ts), prefixed with the task or schedule name. Quiet runs deliver nothing.
 *   Scheduled runs book their outcome: FAILURE_PAUSE_AFTER failures in a row pause the schedule and
 *   raise one alert (`schedule:<id>`).
 * - Every change: `bus.emit("tasks")` (react-query refetches) and an SSE `task` event with the detail.
 * - `tick()` is the `schedules-due` job (every minute, via work(...) in startJobs).
 */
import {
  type AgentTask,
  type AgentTaskInput,
  AgentTaskError,
  type DB,
  FAILURE_PAUSE_AFTER,
  type Schedule,
  ScheduleError,
  type TaskStep,
  appendAgentTaskStep,
  claimDueSchedules,
  createAgentTask,
  failInterruptedAgentTasks,
  finishAgentTask,
  getAgentTask,
  getSchedule,
  isFinished,
  recordRunOutcome,
  setAgentTaskCost,
  setAgentTaskNowLine,
  setAgentTaskStatus,
  shortId,
} from "@steward/core";
import type { ProblemInput } from "../alerts.ts";
import type { TaskBudget } from "./budget.ts";
import type { TaskRunOutput, TaskRunner } from "./runner.ts";

/** SSE event `task`. */
export interface TaskEvent {
  taskId: string;
  kind: "status" | "step" | "now" | "result";
  task?: AgentTask;
  step?: TaskStep;
  text?: string;
}

/** The most one run may spend (USD), by model tier; reserved before it starts. Chat/dashboard tasks use main. */
export const TASK_RUN_CAP_USD = { main: 0.45, fast: 0.1 } as const;
/**
 * The least a run may start with: when the full cap doesn't fit what's left of the allowance or the
 * daily cap, the run starts with what's left (halving down to this floor) and stops cleanly at it.
 */
export const TASK_RUN_FLOOR_USD = 0.05;
export const SKIPPED_OVERLAP = "skipped: the previous run of this schedule was still going";
const usd = (n: number) => `$${n.toFixed(2)}`;

export const budgetRefusal = (capUsd: number, proactive: boolean) =>
  proactive
    ? `Over budget: not enough of today's background allowance left for this run (it may need up to ${usd(capUsd)}). Raise it under Settings → Limits; the schedule runs again at its next time.`
    : `Over budget: not enough of today's spending cap left for this task (it may need up to ${usd(capUsd)}). Raise the cap under Settings → Limits, or try again tomorrow.`;

export interface TaskEngineDeps {
  db: DB;
  runner: TaskRunner;
  budget: TaskBudget;
  /** Send text to the owner (recordingNotifier + channel router in index.ts). */
  deliver(task: AgentTask, text: string): Promise<void>;
  alerts?: { raise(p: ProblemInput): Promise<unknown>; resolve?(key: string): void };
  bus?: { emit(...topics: "tasks"[]): void; publish?(event: string, data: unknown): void };
  log?: { info(o: object, m?: string): void; warn(o: object, m?: string): void };
  now?: () => Date;
  concurrency?: number;
  /** Worst-case spend for one run (default TASK_RUN_CAP_USD by the schedule's tier). */
  runCapUsd?: (task: AgentTask, schedule?: Schedule) => number;
}

interface Entry {
  taskId: string;
  scheduleId: string | null;
  proactive: boolean;
}

export interface TickReport {
  started: number;
  missed: number;
  skipped: number;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class TaskEngine {
  private queue: Entry[] = [];
  private running = new Map<string, { entry: Entry; controller: AbortController }>();
  private waiters: Array<() => void> = [];
  private runner: TaskRunner;
  private readonly now: () => Date;
  private readonly concurrency: number;

  constructor(private readonly deps: TaskEngineDeps) {
    this.runner = deps.runner;
    this.now = deps.now ?? (() => new Date());
    this.concurrency = deps.concurrency ?? 2;
  }

  /** Swap the runner (the real one replaces the stub). */
  setRunner(runner: TaskRunner): void {
    this.runner = runner;
  }

  /** At boot: tasks left open by a crash become failed ("Steward restarted during this task"). Never re-run. */
  async recover(): Promise<AgentTask[]> {
    const failed = await failInterruptedAgentTasks(this.deps.db, this.now());
    for (const t of failed) this.emit({ taskId: t.id, kind: "status", task: t });
    if (failed.length) this.deps.log?.warn({ tasks: failed.map((t) => shortId(t.id)) }, "background tasks interrupted by a restart were marked failed");
    return failed;
  }

  /** Create a task and queue it (chat's start_task, the dashboard). Owner-started unless `proactive`. */
  async launch(input: AgentTaskInput, opts: { proactive?: boolean } = {}): Promise<AgentTask> {
    const task = await createAgentTask(this.deps.db, this.now(), input);
    return this.start(task, opts);
  }

  /** Queue an existing queued task. Returns it (still queued; it starts when a slot is free). */
  async start(task: AgentTask, opts: { proactive?: boolean } = {}): Promise<AgentTask> {
    if (task.status !== "queued") throw new AgentTaskError(`That task is already ${task.status}.`);
    if (this.has(task.id)) return task;
    this.queue.push({ taskId: task.id, scheduleId: task.scheduleId, proactive: opts.proactive ?? false });
    this.emit({ taskId: task.id, kind: "status", task });
    this.pump();
    return task;
  }

  /** Stop a queued or running task (final status "stopped"). A finished task is returned as it is. */
  async stop(idOrPrefix: string): Promise<AgentTask> {
    const task = await getAgentTask(this.deps.db, idOrPrefix);
    if (isFinished(task)) return task;
    this.queue = this.queue.filter((e) => e.taskId !== task.id);
    this.running.get(task.id)?.controller.abort();
    const stopped = (await finishAgentTask(this.deps.db, this.now(), task.id, { status: "stopped" })) ?? (await getAgentTask(this.deps.db, task.id));
    this.emit({ taskId: stopped.id, kind: "status", task: stopped });
    if (stopped.scheduleId && stopped.status === "stopped") await this.book(stopped.scheduleId, stopped, { countFailure: false }).catch(() => {});
    this.settleIdle();
    return stopped;
  }

  /** "Run now" on a schedule: an owner-started run (daily cap only). Doesn't move the next scheduled run. */
  async runScheduleNow(idOrPrefix: string): Promise<AgentTask> {
    const s = await getSchedule(this.deps.db, idOrPrefix);
    if (s.archivedAt) throw new ScheduleError("That schedule is archived.");
    if (this.scheduleBusy(s.id)) throw new ScheduleError("That schedule is already running.");
    const task = await createAgentTask(this.deps.db, this.now(), { title: s.name, goal: s.instruction, origin: "schedule", scheduleId: s.id, ownerQuote: s.ownerQuote });
    return this.start(task, { proactive: false });
  }

  /** A task that was waiting for an approval continues (or starts waiting). For the runner. */
  async setWaitingApproval(taskId: string, waiting: boolean): Promise<AgentTask | null> {
    const t = await setAgentTaskStatus(this.deps.db, this.now(), taskId, waiting ? "waiting_approval" : "working");
    if (t) this.emit({ taskId, kind: "status", task: t });
    return t;
  }

  /** The schedules-due job: claim due schedules (ledger first) and queue their runs. */
  async tick(): Promise<TickReport> {
    const { db, log } = this.deps;
    const now = this.now();
    const { runs, missed } = await claimDueSchedules(db, now);
    const report: TickReport = { started: 0, missed: missed.length, skipped: 0 };
    for (const m of missed) {
      log?.warn({ schedule: shortId(m.schedule.id), due: m.occurrence }, "scheduled run missed (more than 2 h late)");
      this.emit({ taskId: m.task.id, kind: "status", task: m.task });
    }
    for (const r of runs) {
      const s = r.schedule;
      const task = await createAgentTask(db, now, { title: s.name, goal: s.instruction, origin: "schedule", scheduleId: s.id, ownerQuote: s.ownerQuote });
      if (this.scheduleBusy(s.id)) {
        const skipped = (await finishAgentTask(db, now, task.id, { status: "failed", error: SKIPPED_OVERLAP })) ?? task;
        await this.book(s.id, skipped, { countFailure: false });
        this.emit({ taskId: skipped.id, kind: "status", task: skipped });
        log?.warn({ schedule: shortId(s.id) }, "scheduled run skipped: the previous run was still going");
        report.skipped++;
        continue;
      }
      await this.start(task, { proactive: true });
      report.started++;
    }
    return report;
  }

  /** Queued or running in this process. */
  has(taskId: string): boolean {
    return this.running.has(taskId) || this.queue.some((e) => e.taskId === taskId);
  }

  /** Numbers for status lines. */
  stats(): { running: number; queued: number } {
    return { running: this.running.size, queued: this.queue.length };
  }

  /** Resolves when nothing is queued or running (tests, shutdown). */
  idle(): Promise<void> {
    if (!this.running.size && !this.queue.length) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Abort every run (shutdown). Open tasks are failed by `recover` at the next start. */
  abortAll(): void {
    this.queue = [];
    for (const { controller } of this.running.values()) controller.abort();
  }

  // ---------- internals ----------

  private scheduleBusy(scheduleId: string): boolean {
    return this.queue.some((e) => e.scheduleId === scheduleId) || [...this.running.values()].some((r) => r.entry.scheduleId === scheduleId);
  }

  private emit(e: TaskEvent): void {
    this.deps.bus?.publish?.("task", e);
    this.deps.bus?.emit("tasks");
  }

  private settleIdle(): void {
    if (this.running.size || this.queue.length) return;
    const w = this.waiters;
    this.waiters = [];
    for (const resolve of w) resolve();
  }

  private pump(): void {
    while (this.running.size < this.concurrency && this.queue.length) {
      const entry = this.queue.shift()!;
      const controller = new AbortController();
      this.running.set(entry.taskId, { entry, controller });
      void this.execute(entry, controller)
        .catch((err) => this.deps.log?.warn({ task: shortId(entry.taskId), err: message(err) }, "background task crashed"))
        .finally(() => {
          this.running.delete(entry.taskId);
          this.pump();
          this.settleIdle();
        });
    }
  }

  private async book(scheduleId: string, task: AgentTask, opts: { countFailure: boolean }): Promise<void> {
    const { schedule, paused } = await recordRunOutcome(this.deps.db, this.now(), scheduleId, task, opts);
    if (paused) {
      await this.deps.alerts
        ?.raise({
          key: `schedule:${schedule.id}`,
          kind: "job",
          title: `Schedule "${schedule.name}" paused`,
          detail: `It failed ${FAILURE_PAUSE_AFTER} times in a row${task.error ? ` (last error: ${task.error.slice(0, 200)})` : ""}. Resume it on the Tasks page once it's fixed.`,
        })
        .catch((err) => this.deps.log?.warn({ err: message(err) }, "schedule alert failed"));
    } else if (task.status === "done") {
      this.deps.alerts?.resolve?.(`schedule:${schedule.id}`);
    }
    this.deps.bus?.emit("tasks");
  }

  private async deliver(task: AgentTask, text: string): Promise<void> {
    try {
      await this.deps.deliver(task, text);
    } catch (err) {
      this.deps.log?.warn({ task: shortId(task.id), err: message(err) }, "couldn't deliver a background task result");
    }
  }

  private async execute(entry: Entry, controller: AbortController): Promise<void> {
    const { db, budget } = this.deps;
    const task = await getAgentTask(db, entry.taskId);
    if (isFinished(task) || controller.signal.aborted) return;
    const schedule = task.scheduleId ? await getSchedule(db, task.scheduleId).catch(() => undefined) : undefined;
    const fullCap = this.deps.runCapUsd?.(task, schedule) ?? TASK_RUN_CAP_USD[schedule?.tier ?? "main"];
    const ctx = { proactive: entry.proactive };

    // Paused (a ChatGPT plan's usage limit): fail with that reason; like a budget refusal, not a schedule failure.
    const paused = budget.paused?.();
    if (paused) {
      const failed = await finishAgentTask(db, this.now(), task.id, { status: "failed", error: paused });
      if (failed) {
        this.emit({ taskId: failed.id, kind: "status", task: failed });
        if (failed.scheduleId) await this.book(failed.scheduleId, failed, { countFailure: false });
      }
      return;
    }
    // Reserve the full cap, or as much as is left (halving) down to the floor; the run's cost limit is what was reserved.
    let cap = 0;
    for (let want = fullCap; want >= Math.min(TASK_RUN_FLOOR_USD, fullCap) - 1e-9; want /= 2) {
      if (await budget.reserve(want, ctx)) {
        cap = want;
        break;
      }
      if (want <= TASK_RUN_FLOOR_USD) break;
      if (want / 2 < TASK_RUN_FLOOR_USD) want = TASK_RUN_FLOOR_USD * 2; // try the floor itself last
    }
    if (cap === 0) {
      const failed = await finishAgentTask(db, this.now(), task.id, { status: "failed", error: budgetRefusal(Math.min(TASK_RUN_FLOOR_USD, fullCap), entry.proactive) });
      if (failed) {
        this.emit({ taskId: failed.id, kind: "status", task: failed });
        if (failed.scheduleId) await this.book(failed.scheduleId, failed, { countFailure: false });
      }
      return;
    }

    let actual = 0;
    try {
      if (controller.signal.aborted) return;
      const working = await setAgentTaskStatus(db, this.now(), task.id, "working");
      if (!working) return;
      this.emit({ taskId: task.id, kind: "status", task: working });

      // Progress is saved in order, off the runner's path; each write is also pushed live.
      let writes: Promise<unknown> = Promise.resolve();
      const save = (fn: () => Promise<AgentTask | null>) => {
        writes = writes.then(fn).then(
          (t) => t && this.deps.bus?.emit("tasks"),
          (err) => this.deps.log?.warn({ task: shortId(task.id), err: message(err) }, "couldn't save task progress"),
        );
      };
      const onStep = (step: TaskStep) => {
        if (controller.signal.aborted) return;
        const s: TaskStep = { ...step, at: step.at || this.now().toISOString() };
        this.deps.bus?.publish?.("task", { taskId: task.id, kind: "step", step: s } satisfies TaskEvent);
        save(() => appendAgentTaskStep(db, this.now(), task.id, s));
      };
      const onNowLine = (text: string) => {
        if (controller.signal.aborted) return;
        this.deps.bus?.publish?.("task", { taskId: task.id, kind: "now", text } satisfies TaskEvent);
        save(() => setAgentTaskNowLine(db, this.now(), task.id, text));
      };

      let out: TaskRunOutput;
      try {
        out = await this.runner({ task: working, schedule, signal: controller.signal, onStep, onNowLine, maxCostUsd: cap, proactive: entry.proactive });
      } catch (err) {
        out = { result: null, quiet: false, costUsd: 0, error: message(err) || "The run failed." };
      }
      await writes;
      actual = Number.isFinite(out.costUsd) && out.costUsd > 0 ? out.costUsd : 0;

      if (controller.signal.aborted) {
        // Stopped meanwhile: the status is already final; keep what it spent.
        await setAgentTaskCost(db, this.now(), task.id, actual);
        this.deps.bus?.emit("tasks");
        return;
      }
      const failed = Boolean(out.error);
      const quiet = !failed && out.quiet;
      const result = quiet ? null : out.result?.trim() || null;
      const done = await finishAgentTask(db, this.now(), task.id, { status: failed ? "failed" : "done", result, quiet, error: out.error ?? null, costUsd: actual });
      if (!done) {
        await setAgentTaskCost(db, this.now(), task.id, actual);
        return;
      }
      this.emit({ taskId: done.id, kind: "result", task: done, ...(done.result && { text: done.result }) });

      const name = schedule ? `🔁 ${schedule.name}` : `📋 ${done.title}`;
      if (!failed && result) await this.deliver(done, `${name}\n\n${result}`);
      // Owner-started work always reports back; scheduled failures go through the failure counter and its alert.
      if (failed && done.origin !== "schedule") await this.deliver(done, `${name}\n\nI couldn't finish this: ${out.error}`);
      if (done.scheduleId) await this.book(done.scheduleId, done, { countFailure: true });
    } finally {
      budget.settle?.(cap, actual, ctx);
    }
  }
}
