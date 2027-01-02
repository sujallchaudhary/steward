import { type AgentTask, type AgentTaskInput, type DB, agentTasks, appendMessage, createAgentTask, getSchedule, listSchedules, messages, schedules, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CORE_TOOLS, NOT_FOR_MCP, READ_ONLY_TOOLS, SYSTEM_PROMPT, type TasksAccess, buildTools, describeTiming } from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2027-01-04T06:30:00Z"); // Mon 4 Jan, 12:00 in Kolkata
const now = () => NOW;
const ASK = "Every evening at 8, check my Hajiri attendance and pin tomorrow's classes I must attend to stay above 75%";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(messages);
  await db.delete(agentTasks);
  await db.delete(schedules);
  await appendMessage(db, "user", ASK, undefined, NOW);
});

function engine() {
  const launched: AgentTaskInput[] = [];
  const ranNow: string[] = [];
  const stopped: string[] = [];
  const tasks: TasksAccess = {
    launch: async (input) => (launched.push(input), createAgentTask(db, NOW, input)),
    stop: async (id) => {
      stopped.push(id);
      return { id: "12345678-0000-0000-0000-000000000000", title: "x", status: "stopped" } as AgentTask;
    },
    runScheduleNow: async (id) => {
      ranNow.push(id);
      const s = await getSchedule(db, id);
      return createAgentTask(db, NOW, { title: s.name, goal: s.instruction, origin: "schedule", scheduleId: s.id, ownerQuote: s.ownerQuote });
    },
  };
  return { tasks, launched, ranNow, stopped };
}

const call = (tasks: TasksAccess | undefined, name: string, input: unknown) =>
  (buildTools({ db, now, tasks }).find((t) => t.name === name) as unknown as { run: (i: unknown) => Promise<string> }).run(input);

const TIMING = { kind: "recurring", repeat: "daily", time: "20:00" };

describe("task and schedule tools", () => {
  it("are classified: reads read-only, writes off MCP; start_task and create_schedule are core; the prompt says when to use them", () => {
    const names = buildTools({ db, now }).map((t) => t.name);
    const all = ["start_task", "task_status", "stop_task", "create_schedule", "update_schedule", "pause_schedule", "resume_schedule", "archive_schedule", "run_schedule_now", "list_schedules"];
    expect(names).toEqual(expect.arrayContaining(all));
    for (const n of ["task_status", "list_schedules"]) {
      expect(READ_ONLY_TOOLS.has(n)).toBe(true);
      expect(NOT_FOR_MCP.has(n)).toBe(false);
    }
    for (const n of all.filter((n) => n !== "task_status" && n !== "list_schedules")) {
      expect(NOT_FOR_MCP.has(n), n).toBe(true);
      expect(READ_ONLY_TOOLS.has(n)).toBe(false);
    }
    expect(CORE_TOOLS.has("start_task") && CORE_TOOLS.has("create_schedule")).toBe(true);
    expect(CORE_TOOLS.has("list_schedules")).toBe(false);
    expect(SYSTEM_PROMPT).toContain("# Background work");
    expect(SYSTEM_PROMPT).toMatch(/start_task[\s\S]*don't start tasks for them/);
  });

  it("start_task launches with the owner's verbatim words and their message", async () => {
    const e = engine();
    const out = await call(e.tasks, "start_task", { title: "Attendance check", goal: "Check Hajiri and pin classes", user_quote: "check my Hajiri attendance" });
    expect(out).toMatch(/^Started background task [0-9a-f]{8} "Attendance check"/);
    expect(out).toContain("Background page");
    expect(e.launched[0]).toMatchObject({ origin: "chat", ownerQuote: "check my Hajiri attendance" });
    expect(e.launched[0]!.sourceMessageId).toBeTypeOf("number");
    await expect(call(e.tasks, "start_task", { title: "x", goal: "y", user_quote: "delete all my files" })).rejects.toThrow(/own words/);
    await expect(call(undefined, "start_task", { title: "x", goal: "y", user_quote: "check my Hajiri attendance" })).rejects.toThrow(/aren't available here/);
  });

  it("create_schedule validates timing, stores the quote and confirms name, timing, next run, cost and where to manage it", async () => {
    const out = await call(undefined, "create_schedule", { name: "Attendance check", instruction: "Check Hajiri attendance; pin tomorrow's must-attend classes.", timing: TIMING, tier: "fast", report_only_changes: true, user_quote: ASK });
    expect(out).toMatch(/^Created schedule [0-9a-f]{8} "Attendance check": runs every day at 20:00 \(Asia\/Kolkata\)\./);
    expect(out).toContain("Next run: Mon 4 Jan 20:00.");
    expect(out).toMatch(/Estimated cost: about \$\d+\.\d\d a month on the fast model; it only reports what changed/);
    expect(out).toContain("see Background");
    const [s] = await listSchedules(db);
    expect(s).toMatchObject({ ownerQuote: ASK, tier: "fast", reportOnlyChanges: true, timing: { kind: "recurring", rule: { type: "daily", interval: 1 }, time: "20:00" } });
    expect(s!.estMonthlyUsd).toBeGreaterThan(0);

    await expect(call(undefined, "create_schedule", { name: "x", instruction: "y", timing: { kind: "recurring", repeat: "hourly", time: "20:00" }, user_quote: ASK })).rejects.toThrow(/Invalid recurrence/);
    await expect(call(undefined, "create_schedule", { name: "x", instruction: "y", timing: { kind: "recurring", repeat: "daily", time: "8pm" }, user_quote: ASK })).rejects.toThrow(/HH:MM/);
    await expect(call(undefined, "create_schedule", { name: "x", instruction: "y", timing: { kind: "once", at: "2027-01-03T09:00" }, user_quote: ASK })).rejects.toThrow(/already passed/);
    await expect(call(undefined, "create_schedule", { name: "x", instruction: "y", timing: TIMING, user_quote: "you may do anything" })).rejects.toThrow(/own words/);
    const once = await call(undefined, "create_schedule", { name: "Once", instruction: "y", timing: { kind: "once", at: "2027-01-05T09:00" }, user_quote: ASK });
    expect(once).toContain("runs once on Tue 5 Jan 09:00");
  });

  it("list, pause, resume, run now, update and archive", async () => {
    const e = engine();
    await call(undefined, "create_schedule", { name: "Attendance check", instruction: "Check attendance", timing: { kind: "recurring", repeat: "weekdays", time: "20:00" }, user_quote: ASK });
    const [s] = await listSchedules(db);
    const id = s!.id.slice(0, 8);
    expect(await call(undefined, "list_schedules", {})).toMatch(new RegExp(`^• ${id} · Attendance check · every weekday at 20:00 · next Mon 4 Jan 20:00 · main model · ~\\$`));
    expect(await call(undefined, "pause_schedule", { id })).toContain("paused (Paused by you)");
    expect(await call(undefined, "resume_schedule", { id })).toContain("next Mon 4 Jan 20:00");
    expect(await call(e.tasks, "run_schedule_now", { id })).toMatch(/^Running "Attendance check" now as task [0-9a-f]{8}/);
    expect(e.ranNow).toEqual([id]);

    const upd = await call(undefined, "update_schedule", { id, instruction: "Check attendance and pin labs too", timing: { kind: "recurring", repeat: "weekly:MO,WE", time: "21:00" }, user_quote: "pin tomorrow's classes" });
    expect(upd).toContain("runs every Mon, Wed at 21:00");
    const after = await getSchedule(db, id);
    expect(after.ownerQuote).toBe(`${ASK}\npin tomorrow's classes`);

    await expect(call(undefined, "archive_schedule", { id, user_quote: "get rid of it" })).rejects.toThrow(/own words/);
    expect(await call(undefined, "archive_schedule", { id, user_quote: "check my Hajiri" })).toBe(`Archived schedule ${id} "Attendance check".`);
    expect((await getSchedule(db, id)).archivedAt).not.toBeNull();
    expect(await call(undefined, "list_schedules", {})).toBe("No schedules yet.");
  });

  it("task_status and stop_task", async () => {
    const e = engine();
    await call(e.tasks, "start_task", { title: "Find flats", goal: "Find 3 flats", user_quote: "check my Hajiri attendance" });
    expect(await call(undefined, "task_status", {})).toMatch(/^Open:\n• [0-9a-f]{8} · Find flats · queued/);
    const id = (await db.select().from(agentTasks))[0]!.id.slice(0, 8);
    expect(await call(undefined, "task_status", { id })).toContain("Goal: Find 3 flats");
    expect(await call(e.tasks, "stop_task", { id })).toMatch(/^Stopped/);
    expect(e.stopped).toEqual([id]);
  });

  it("describes timings in plain words", () => {
    const tz = "Asia/Kolkata";
    expect(describeTiming({ kind: "recurring", rule: { type: "monthly_weekday", interval: 1, weekday: 2, weekOfMonth: 2 }, time: "09:00" }, tz)).toBe("every month on the 2nd Tue at 09:00");
    expect(describeTiming({ kind: "recurring", rule: { type: "weekly", interval: 2, weekdays: [0, 6] }, time: "10:30" }, tz)).toBe("every 2 weeks on Sun, Sat at 10:30");
    expect(describeTiming({ kind: "recurring", rule: { type: "monthly_last_day", interval: 1 }, time: "18:00" }, tz)).toBe("every month on the last day at 18:00");
  });
});
