/**
 * Dashboard API for background tasks and schedules, mounted on the authenticated /api app by http.ts:
 *   GET   /tasks?status=open|finished&limit=   { tasks: AgentTask[] }   (other `status` values: the to-do list route)
 *   GET   /tasks/:id                           AgentTask
 *   POST  /tasks/:id/stop                      AgentTask
 *   GET   /schedules                           { schedules: (Schedule & { nextRuns })[] }   (?archived=1 includes archived)
 *   GET   /schedules/:id                       Schedule & { nextRuns, runs: AgentTask[] (last 20) }
 *   POST  /schedules                           Schedule (201)   ownerQuote = "Created in the dashboard: <instruction>"
 *   PATCH /schedules/:id                       Schedule
 *   POST  /schedules/:id/run                   AgentTask
 *   POST  /schedules/:id/archive               { ok: true }
 * Everything goes through core services; runs go through the TaskEngine.
 */
import {
  type DB,
  SCHEDULE_TIERS,
  type Schedule,
  archiveSchedule,
  createSchedule,
  getAgentTask,
  getSchedule,
  listAgentTasks,
  listSchedules,
  nextRuns,
  scheduleRuns,
  updateSchedule,
} from "@steward/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { TaskEngine } from "./tasks/engine.ts";

type Body = <S extends z.ZodType>(c: Context, schema: S) => Promise<z.infer<S>>;

export interface TaskRoutesDeps {
  db: DB;
  /** Absent: stop / run answer 503. */
  engine?: TaskEngine;
  now: () => Date;
  body: Body;
  /** Resuming or archiving a schedule clears its "paused" alert. */
  alerts?: { resolve?(key: string): void };
}

const ruleSchema = z.union([
  z.string().trim().min(1).max(40),
  z.object({ type: z.literal("daily"), interval: z.number().int().min(1).max(52).default(1) }),
  z.object({ type: z.literal("weekly"), interval: z.number().int().min(1).max(52).default(1), weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7) }),
  z.object({ type: z.literal("monthly"), interval: z.number().int().min(1).max(52).default(1), monthDay: z.number().int().min(1).max(31) }),
  z.object({ type: z.literal("monthly_last_day"), interval: z.number().int().min(1).max(52).default(1) }),
  z.object({
    type: z.literal("monthly_weekday"),
    interval: z.number().int().min(1).max(52).default(1),
    weekday: z.number().int().min(0).max(6),
    weekOfMonth: z.number().int().min(1).max(5),
  }),
]);

export const timingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("once"), at: z.string().trim().min(10).max(40) }),
  z.object({ kind: z.literal("recurring"), rule: ruleSchema, time: z.string().trim().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'a local time "HH:MM"') }),
]);

const scheduleBody = z.object({
  name: z.string().trim().min(1).max(80),
  instruction: z.string().trim().min(1).max(4000),
  timing: timingSchema,
  tier: z.enum(SCHEDULE_TIERS).optional(),
  reportOnlyChanges: z.boolean().optional(),
});
const patchBody = scheduleBody.partial().extend({ active: z.boolean().optional() });

/** The engine isn't wired (503). */
export class TasksUnavailableError extends Error {}

export const DASHBOARD_QUOTE = "Created in the dashboard: ";

const withNextRuns = (s: Schedule) => ({ ...s, nextRuns: nextRuns(s, 3).map((d) => d.toISOString()) });

export function mountTaskRoutes(api: Hono, deps: TaskRoutesDeps): void {
  const { db, now, body } = deps;
  const engine = () => {
    if (!deps.engine) throw new TasksUnavailableError("Background tasks aren't running on this server.");
    return deps.engine;
  };

  // GET /tasks is shared with the owner's to-do list: only status=open|finished is answered here.
  api.get("/tasks", async (c, next) => {
    const status = c.req.query("status");
    if (status !== "open" && status !== "finished") return next();
    const limit = Math.min(Math.max(Number(c.req.query("limit")) || 50, 1), 200);
    return c.json({ tasks: await listAgentTasks(db, { status, limit }) });
  });
  api.get("/tasks/:id", async (c) => c.json(await getAgentTask(db, c.req.param("id"))));
  api.post("/tasks/:id/stop", async (c) => c.json(await engine().stop(c.req.param("id"))));

  api.get("/schedules", async (c) => {
    const rows = await listSchedules(db, { includeArchived: c.req.query("archived") === "1" });
    return c.json({ schedules: rows.map(withNextRuns) });
  });
  api.get("/schedules/:id", async (c) => {
    const s = await getSchedule(db, c.req.param("id"));
    return c.json({ ...withNextRuns(s), runs: await scheduleRuns(db, s.id, 20) });
  });
  api.post("/schedules", async (c) => {
    const b = await body(c, scheduleBody);
    const s = await createSchedule(db, now(), { ...b, ownerQuote: DASHBOARD_QUOTE + b.instruction });
    return c.json(s, 201);
  });
  api.patch("/schedules/:id", async (c) => {
    const b = await body(c, patchBody);
    // A new instruction from the dashboard is the owner's own words for the runs from now on.
    const s = await updateSchedule(db, now(), c.req.param("id"), { ...b, ...(b.instruction !== undefined && { ownerQuote: DASHBOARD_QUOTE + b.instruction }) });
    if (b.active === true) deps.alerts?.resolve?.(`schedule:${s.id}`);
    return c.json(s);
  });
  api.post("/schedules/:id/run", async (c) => c.json(await engine().runScheduleNow(c.req.param("id"))));
  api.post("/schedules/:id/archive", async (c) => {
    const s = await archiveSchedule(db, now(), c.req.param("id"));
    deps.alerts?.resolve?.(`schedule:${s.id}`);
    return c.json({ ok: true as const });
  });
}
