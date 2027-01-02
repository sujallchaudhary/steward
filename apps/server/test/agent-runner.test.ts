import type { ClaudeClient } from "@steward/brain";
import { type AgentTask, type DB, agentTasks, createSchedule, getAgentTask, getSchedule, insights, llmUsage, messages, schedules, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentRunner } from "../src/tasks/agent-runner.ts";
import { TaskEngine } from "../src/tasks/engine.ts";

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
  await db.delete(llmUsage);
  await db.delete(messages);
  await db.delete(insights);
});

type Params = { stream?: boolean; tools: Array<{ name: string; run: (i: unknown) => Promise<string> }>; messages: Array<{ role: string; content: Array<{ text: string }> | string }> };
type Round = { text?: string; call?: { name: string; input: unknown }; input?: number; thinking?: string };

/** Scripted Claude tool runner (streamed, as the runner always streams). `script` picks the rounds from the request. */
function fakeClaude(script: (brief: string) => Round[], opts: { gate?: Promise<void> } = {}) {
  const briefs: string[] = [];
  const client: ClaudeClient = {
    beta: {
      messages: {
        toolRunner: (params: Params, options?: { signal?: AbortSignal }) => {
          const first = params.messages[0]!.content;
          const brief = typeof first === "string" ? first : first[0]!.text;
          briefs.push(brief);
          const rounds = script(brief);
          return (async function* () {
            for (const r of rounds) {
              if (opts.gate) {
                await opts.gate;
                if (options?.signal?.aborted) throw Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" });
              }
              const msg = {
                model: "claude-opus-5-5",
                content: r.text !== undefined ? [{ type: "text", text: r.text }] : [],
                stop_reason: r.call ? "tool_use" : "end_turn",
                usage: { input_tokens: r.input ?? 1000, output_tokens: 50 },
              };
              const listeners: Record<string, Array<(d: string) => void>> = {};
              yield {
                on(ev: string, fn: (d: string) => void) {
                  (listeners[ev] ??= []).push(fn);
                  return this;
                },
                async finalMessage() {
                  if (r.thinking) for (const fn of listeners.thinking ?? []) fn(r.thinking);
                  return msg;
                },
              };
              if (r.call) await params.tools.find((t) => t.name === r.call!.name)!.run(r.call.input);
            }
          })();
        },
      },
    } as unknown as ClaudeClient["beta"],
  };
  return { client, briefs };
}

const until = async (cond: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

function setup(client: ClaudeClient, opts: { clock?: { now: Date }; cap?: number } = {}) {
  const clock = opts.clock ?? { now: new Date("2027-01-04T19:59:00Z") };
  const deliver = vi.fn(async (_task: AgentTask, _text: string) => {});
  const engine = new TaskEngine({
    db,
    runner: createAgentRunner({ agent: () => ({ db, client, dailyBudgetUsd: 50 }), now: () => clock.now }),
    budget: { reserve: async () => true },
    deliver,
    now: () => clock.now,
    ...(opts.cap !== undefined && { runCapUsd: () => opts.cap! }),
  });
  return { engine, deliver, clock };
}

const chatTask = { title: "Attendance check", goal: "Check Hajiri attendance and pin classes", origin: "chat" as const, ownerQuote: "check my attendance and pin tomorrow's classes" };

describe("the agent runner (real runner, fake model)", () => {
  it("runs the task, forwards steps and the now line, records cost on `task` and delivers the result", async () => {
    const { client } = fakeClaude(() => [{ call: { name: "list_tasks", input: {} }, thinking: "Looking at the owner's tasks first.\nThen answer." }, { text: "Physics is at 71%: pinned tomorrow's lecture." }]);
    const { engine, deliver } = setup(client);
    const t = await engine.launch(chatTask);
    await engine.idle();
    const done = await getAgentTask(db, t.id);
    expect(done).toMatchObject({ status: "done", result: "Physics is at 71%: pinned tomorrow's lecture.", quiet: false });
    expect(done.steps.map((s) => `${s.label}:${s.status}`)).toEqual(["Checking your tasks:ok"]);
    expect(done.costUsd).toBeGreaterThan(0);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ id: t.id }), "📋 Attendance check\n\nPhysics is at 71%: pinned tomorrow's lecture.");
    const used = await db.select().from(llmUsage);
    expect(new Set(used.map((u) => u.route))).toEqual(new Set(["task"]));
    // Nothing was written to the chat log by the runner (delivery is the engine's job).
    expect(await db.select().from(messages)).toHaveLength(0);
  });

  it("the live now line comes from the running step or the first line of the thinking", async () => {
    const lines: string[] = [];
    const runner = createAgentRunner({ agent: () => ({ db, client: fakeClaude(() => [{ thinking: "Checking Hajiri first.\nmore", call: { name: "list_tasks", input: {} } }, { text: "ok" }]).client, dailyBudgetUsd: 50 }) });
    const task = (await engine0().launch(chatTask)) as AgentTask;
    const out = await runner({ task, signal: new AbortController().signal, onStep: () => {}, onNowLine: (l) => lines.push(l), maxCostUsd: 1, proactive: false });
    expect(out.result).toBe("ok");
    expect(lines).toEqual(["Checking Hajiri first.", "Checking your tasks"]);
  });

  it("NO_REPLY is a quiet run: nothing is delivered", async () => {
    const { client } = fakeClaude(() => [{ text: "  NO_REPLY \n" }]);
    const { engine, deliver } = setup(client);
    const t = await engine.launch(chatTask);
    await engine.idle();
    expect(await getAgentTask(db, t.id)).toMatchObject({ status: "done", quiet: true, result: null });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("stops at the run's cost cap and reports it", async () => {
    const { client } = fakeClaude(() => [{ call: { name: "list_tasks", input: {} }, input: 100_000 }, { call: { name: "list_goals", input: {} }, input: 100_000 }, { text: "never" }]);
    const { engine, deliver } = setup(client, { cap: 0.5 });
    const t = await engine.launch(chatTask);
    await engine.idle();
    const done = await getAgentTask(db, t.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe("Stopped at its cost limit ($0.50) before finishing.");
    expect(deliver.mock.calls[0]![1]).toContain("I couldn't finish this: Stopped at its cost limit ($0.50)");
  });

  it("Stop aborts the run (the signal reaches the model call) and keeps what it spent", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const { client } = fakeClaude(() => [{ call: { name: "list_tasks", input: {} } }, { text: "never" }], { gate });
    const { engine, deliver } = setup(client);
    const t = await engine.launch(chatTask);
    await until(async () => (await getAgentTask(db, t.id)).status === "working");
    await engine.stop(t.id);
    open();
    await engine.idle();
    expect((await getAgentTask(db, t.id)).status).toBe("stopped");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("lists what the run saved in the result's footer", async () => {
    const { client } = fakeClaude(() => [{ call: { name: "remember", input: { text: "Attends classes at the engineering college", kind: "fact", source_quote: "x" } } }, { text: "Pinned Physics." }]);
    const { engine } = setup(client);
    const t = await engine.launch(chatTask);
    await engine.idle();
    expect((await getAgentTask(db, t.id)).result).toBe("Pinned Physics.\n\nSaved: 1 memory (see Memory → Saved by tasks)");
    const [m] = await db.select().from(insights);
    expect(m).toMatchObject({ source: "task", agentTaskId: t.id, status: "confirmed" });
  });

  it("end to end: a schedule fires, delivers, books its baseline; the next run sees it and stays quiet when nothing changed", async () => {
    const clock = { now: new Date("2027-01-04T19:59:00Z") };
    const { client, briefs } = fakeClaude((brief) => (brief.includes("Physics 71%") ? [{ text: "NO_REPLY" }] : [{ call: { name: "list_tasks", input: {} } }, { text: "Physics 71%: attend tomorrow's 9:00 lecture." }]));
    const { engine, deliver } = setup(client, { clock });
    const s = await createSchedule(db, clock.now, {
      name: "Attendance check",
      instruction: "Check Hajiri attendance and pin tomorrow's must-attend classes",
      ownerQuote: "Every evening at 8, check my Hajiri attendance and pin tomorrow's classes I must attend to stay above 75%",
      timing: { kind: "recurring", rule: "daily", time: "20:00" },
      reportOnlyChanges: true,
      tier: "fast",
    });

    clock.now = new Date("2027-01-04T20:00:30Z");
    expect(await engine.tick()).toMatchObject({ started: 1 });
    await engine.idle();
    expect(deliver).toHaveBeenCalledWith(expect.anything(), "🔁 Attendance check\n\nPhysics 71%: attend tomorrow's 9:00 lecture.");
    let sched = await getSchedule(db, s.id);
    expect(sched.baseline).toBe("Physics 71%: attend tomorrow's 9:00 lecture.");
    expect(sched.nextRunAt?.toISOString()).toBe("2027-01-05T20:00:00.000Z");
    expect(briefs[0]).toContain("This is the first report");
    expect(new Set((await db.select().from(llmUsage)).map((u) => u.route))).toEqual(new Set(["task_scheduled"]));

    clock.now = new Date("2027-01-05T20:00:10Z");
    await engine.tick();
    await engine.idle();
    expect(briefs[1]).toMatch(/Report only what changed since the last report \(Mon 4 Jan 20:00\)/);
    expect(deliver).toHaveBeenCalledTimes(1); // quiet second run
    sched = await getSchedule(db, s.id);
    expect(sched.baseline).toBe("Physics 71%: attend tomorrow's 9:00 lecture.");
    expect(sched.consecutiveFailures).toBe(0);
  });
});

/** An engine with a no-op runner, just to create queued tasks for direct runner calls. */
function engine0() {
  return new TaskEngine({ db, runner: async () => ({ result: null, quiet: true, costUsd: 0 }), budget: { reserve: async () => true }, deliver: async () => {}, concurrency: 0 });
}
