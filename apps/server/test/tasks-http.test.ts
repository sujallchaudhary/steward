import { type DB, createAgentTask, createTask, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EventBus } from "../src/events.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { TaskEngine } from "../src/tasks/engine.ts";
import { RUNNER_MISSING, type TaskRunOutput, stubRunner } from "../src/tasks/runner.ts";

let db: DB;
let close: () => Promise<void>;
let app: ReturnType<typeof createHttpApp>;
let engine: TaskEngine;
let cookie: string;
const bus = new EventBus();
const SECRET = "s".repeat(40);
const NOW = new Date("2027-01-04T08:00:00Z"); // Monday
const resolved: string[] = [];

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  engine = new TaskEngine({ db, runner: stubRunner, budget: { reserve: async () => true }, deliver: async () => {}, bus, now: () => NOW });
  app = createHttpApp({
    db,
    env: { APP_SECRET: SECRET, PUBLIC_URL: "http://localhost:8080" },
    store: new IntegrationStore(db, SECRET),
    google: { clientId: "", clientSecret: "", publicUrl: "http://localhost:8080" },
    log: pino({ level: "silent" }),
    bus,
    tasks: engine,
    alerts: { active: () => [], dismiss: () => false, resolve: (k) => void resolved.push(k) },
    now: () => NOW,
  });
  const link = await createLoginLink(db, "http://localhost:8080", NOW);
  const res = await app.request(link.replace("http://localhost:8080", ""));
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
});
afterAll(() => close());

const req = (path: string, init: { method?: string; body?: unknown } = {}) =>
  app.request(path, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json" },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  });

type ScheduleJson = { id: string; name: string; ownerQuote: string; tz: string; nextRunAt: string; active: boolean; nextRuns: string[]; timing: unknown; pausedReason: string | null };

describe("tasks & schedules API", () => {
  it("needs a session", async () => {
    for (const path of ["/api/schedules", "/api/tasks?status=open", "/api/tasks/abcd1234"]) expect((await app.request(path)).status).toBe(401);
    expect((await app.request("/api/schedules", { method: "POST" })).status).toBe(401);
  });

  it("creates a schedule from the dashboard, lists it with the next 3 runs, edits, pauses and resumes it", async () => {
    const created = await req("/api/schedules", {
      method: "POST",
      body: { name: "Attendance", instruction: "Check Hajiri attendance", timing: { kind: "recurring", rule: { type: "weekly", weekdays: [1, 2, 3, 4, 5] }, time: "09:00" }, reportOnlyChanges: true },
    });
    expect(created.status).toBe(201);
    const s = (await created.json()) as ScheduleJson;
    expect(s.ownerQuote).toBe("Created in the dashboard: Check Hajiri attendance");
    expect(s.tz).toBe("Asia/Kolkata");
    expect(s.nextRunAt).toBe("2027-01-05T03:30:00.000Z"); // 09:00 IST Monday already passed at 13:30 IST

    const list = (await (await req("/api/schedules")).json()) as { schedules: ScheduleJson[] };
    expect(list.schedules).toHaveLength(1);
    expect(list.schedules[0]!.nextRuns).toEqual(["2027-01-05T03:30:00.000Z", "2027-01-06T03:30:00.000Z", "2027-01-07T03:30:00.000Z"]);

    const edited = (await (await req(`/api/schedules/${s.id}`, { method: "PATCH", body: { instruction: "Check attendance and marks", timing: { kind: "recurring", rule: "daily", time: "18:00" } } })).json()) as ScheduleJson;
    expect(edited.ownerQuote).toBe("Created in the dashboard: Check attendance and marks");
    expect(edited.nextRunAt).toBe("2027-01-04T12:30:00.000Z");

    const paused = (await (await req(`/api/schedules/${s.id}`, { method: "PATCH", body: { active: false } })).json()) as ScheduleJson;
    expect(paused).toMatchObject({ active: false, pausedReason: "Paused by you" });
    const again = (await (await req("/api/schedules")).json()) as { schedules: ScheduleJson[] };
    expect(again.schedules[0]!.nextRuns).toEqual([]);
    const resumed = (await (await req(`/api/schedules/${s.id}`, { method: "PATCH", body: { active: true } })).json()) as ScheduleJson;
    expect(resumed).toMatchObject({ active: true, pausedReason: null });
    expect(resolved).toContain(`schedule:${s.id}`);
  });

  it("validates timing", async () => {
    const bad = [
      { kind: "recurring", rule: "daily", time: "9am" },
      { kind: "recurring", rule: { type: "weekly", weekdays: [] }, time: "09:00" },
      { kind: "once", at: "2026-01-01T09:00" },
      { kind: "sometimes" },
    ];
    for (const timing of bad) {
      const res = await req("/api/schedules", { method: "POST", body: { name: "x", instruction: "y", timing } });
      expect(res.status, JSON.stringify(timing)).toBe(400);
    }
  });

  it("runs a schedule now, shows it in the schedule's runs and the task list, and archives it", async () => {
    const s = (await (await req("/api/schedules", { method: "POST", body: { name: "Flights", instruction: "Check fares", timing: { kind: "once", at: "2027-01-10T09:00" } } })).json()) as ScheduleJson;
    const run = await req(`/api/schedules/${s.id}/run`, { method: "POST" });
    expect(run.status).toBe(200);
    const task = (await run.json()) as { id: string; status: string; scheduleId: string; origin: string };
    expect(task).toMatchObject({ status: "queued", scheduleId: s.id, origin: "schedule" });
    await engine.idle();

    const one = (await (await req(`/api/tasks/${task.id.slice(0, 8)}`)).json()) as { status: string; error: string };
    expect(one).toMatchObject({ status: "failed", error: RUNNER_MISSING });
    const detail = (await (await req(`/api/schedules/${s.id}`)).json()) as ScheduleJson & { runs: Array<{ id: string }> };
    expect(detail.runs.map((r) => r.id)).toEqual([task.id]);
    expect(detail.nextRuns).toEqual(["2027-01-10T03:30:00.000Z"]);
    const finished = (await (await req("/api/tasks?status=finished")).json()) as { tasks: Array<{ id: string }> };
    expect(finished.tasks.map((t) => t.id)).toContain(task.id);

    expect(await (await req(`/api/schedules/${s.id}/archive`, { method: "POST" })).json()).toEqual({ ok: true });
    const list = (await (await req("/api/schedules")).json()) as { schedules: ScheduleJson[] };
    expect(list.schedules.map((x) => x.id)).not.toContain(s.id);
    expect((await req(`/api/schedules/${s.id}/run`, { method: "POST" })).status).toBe(400);
  });

  it("stops an open task; GET /api/tasks without status=open|finished is still the to-do list", async () => {
    const t = await createAgentTask(db, NOW, { title: "Research", goal: "flats", origin: "manual", ownerQuote: "q" });
    const open = (await (await req("/api/tasks?status=open&limit=5")).json()) as { tasks: Array<{ id: string }> };
    expect(open.tasks.map((x) => x.id)).toEqual([t.id]);
    const stopped = (await (await req(`/api/tasks/${t.id}/stop`, { method: "POST" })).json()) as { status: string };
    expect(stopped.status).toBe("stopped");
    expect(((await (await req("/api/tasks?status=open")).json()) as { tasks: unknown[] }).tasks).toEqual([]);

    await createTask(db, { title: "Book dentist" }, NOW);
    const todos = (await (await req("/api/tasks")).json()) as Array<{ title: string }>;
    expect(Array.isArray(todos)).toBe(true);
    expect(todos.map((x) => x.title)).toContain("Book dentist");
    expect((await req("/api/tasks/00000000")).status).toBe(404);
  });

  it("streams task events over SSE", async () => {
    const res = await req("/api/events");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const readUntil = async (needle: string) => {
      const end = Date.now() + 3000;
      while (!text.includes(needle)) {
        if (Date.now() > end) throw new Error(`no ${needle} in ${text}`);
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
      }
    };
    await readUntil("event: ready");
    let release: ((o: TaskRunOutput) => void) | undefined;
    engine.setRunner(() => new Promise((r) => (release = r)));
    const t = await engine.launch({ title: "Live", goal: "watch", origin: "manual", ownerQuote: "q" });
    await readUntil("event: task");
    expect(text).toContain(`"taskId":"${t.id}"`);
    await readUntil('"status":"working"');
    release!({ result: "done", quiet: false, costUsd: 0 });
    await readUntil('"kind":"result"');
    await reader.cancel();
    await engine.idle();
    engine.setRunner(stubRunner);
  });
});
