/**
 * Domain tools for the conversation agent. Every write to the user's data goes through here.
 * Tool results are compact text the model can quote back; ids are 8-char short ids.
 */
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { ToolError } from "@anthropic-ai/sdk/lib/tools/ToolError";
import {
  type DB,
  ENERGY_LEVELS,
  GOAL_HORIZONS,
  GOAL_STATUSES,
  MODE_KINDS,
  type Goal,
  type Task,
  TASK_CONTEXTS,
  TASK_KINDS,
  TASK_STATUSES,
  addMinutesTo,
  createGoal,
  createTask,
  endMode,
  formatLocalShort,
  getProfile,
  listGoals,
  listTasks,
  containsSecret,
  logToolCall,
  quoteIsFromUser,
  recentMessages,
  parseDuration,
  parseUserDateTime,
  setMode,
  shortId,
  updateGoal,
  updateProfile,
  updateTask,
} from "@steward/core";
import { z } from "zod";

export interface ToolContext {
  db: DB;
  now: () => Date;
}

/** Turn thrown errors into tool errors the model can read and recover from. */
async function guard(fn: () => Promise<string>): Promise<string> {
  try {
    return await fn();
  } catch (err) {
    throw new ToolError(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const dateLike = z
  .string()
  .describe("User-local date or datetime: YYYY-MM-DD or YYYY-MM-DDTHH:mm (or ISO with offset).");
const localDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Local date YYYY-MM-DD");

function fmtTask(t: Task, tz: string): string {
  const bits = [`${shortId(t.id)} · ${t.title}`, t.kind, t.status];
  if (t.dueAt) bits.push(`due ${formatLocalShort(t.dueAt, tz)}`);
  if (t.scheduledFor) bits.push(`planned ${t.scheduledFor}`);
  if (t.estMin) bits.push(`${t.estMin}m`);
  if (t.energy) bits.push(`${t.energy} energy`);
  if (t.person) bits.push(`with ${t.person}`);
  if (t.recurrence) bits.push(`repeats ${t.recurrence}`);
  if (t.snoozedUntil) bits.push(`snoozed until ${formatLocalShort(t.snoozedUntil, tz)}`);
  if (t.goalId) bits.push(`goal ${shortId(t.goalId)}`);
  return bits.join(" · ");
}

function fmtGoal(g: Goal): string {
  return [`${shortId(g.id)} · ${g.title}`, g.status, g.horizon, g.area ?? "-", g.why ? `why: ${g.why}` : ""]
    .filter(Boolean)
    .join(" · ");
}

const taskFields = {
  notes: z.string().nullable().optional(),
  kind: z.enum(TASK_KINDS).optional().describe("commitment = a promise the user made to someone; follow_up = waiting on someone else"),
  due: dateLike.nullable().optional().describe("Hard deadline (local). Date-only means end of that day."),
  scheduled_for: localDay.nullable().optional().describe("Local date the user intends to do it"),
  est_min: z.number().int().min(1).max(1440).nullable().optional(),
  energy: z.enum(ENERGY_LEVELS).nullable().optional(),
  context: z.enum(TASK_CONTEXTS).nullable().optional(),
  person: z.string().nullable().optional(),
  goal_id: z.string().nullable().optional().describe("Goal short id to link"),
  priority: z.number().int().min(-1).max(2).optional().describe("-1 low, 0 normal, 1 high, 2 urgent"),
  recurrence: z
    .string()
    .nullable()
    .optional()
    .describe('"daily" | "weekdays" | "weekly:MO,TH" | "monthly:15"'),
};

/** Guardrail: every tool call is written to the audit log (tool_calls), success or failure. */
function withAudit<T extends { name: string; run: (input: never, ...rest: never[]) => unknown }>(db: DB, tools: T[]): T[] {
  for (const t of tools) {
    const run = t.run.bind(t) as (input: unknown, ...rest: unknown[]) => Promise<unknown>;
    (t as { run: unknown }).run = async (input: unknown, ...rest: unknown[]) => {
      try {
        const result = await run(input, ...rest);
        await logToolCall(db, t.name, input, true, typeof result === "string" ? result : JSON.stringify(result));
        return result;
      } catch (err) {
        await logToolCall(db, t.name, input, false, err instanceof Error ? err.message : String(err)).catch(() => {});
        throw err;
      }
    };
  }
  return tools;
}

export function buildTools({ db, now }: ToolContext) {
  return withAudit(db, domainTools({ db, now }));
}

function domainTools({ db, now }: ToolContext) {
  const tz = async () => (await getProfile(db)).timezone;
  const toDate = async (v: string | null | undefined) =>
    v === undefined ? undefined : v === null ? null : parseUserDateTime(v, await tz());

  return [
    betaZodTool({
      name: "create_task",
      description:
        "Create a task, commitment or follow-up. Use when the user asks to add/remind/track something, or confirms an inferred commitment.",
      inputSchema: z.object({ title: z.string().min(1), status: z.enum(TASK_STATUSES).optional(), ...taskFields }),
      run: (i) =>
        guard(async () => {
          const t = await createTask(
            db,
            {
              title: i.title,
              notes: i.notes,
              kind: i.kind,
              status: i.status ?? (i.scheduled_for ? "scheduled" : "inbox"),
              dueAt: await toDate(i.due),
              scheduledFor: i.scheduled_for,
              estMin: i.est_min,
              energy: i.energy,
              context: i.context,
              person: i.person,
              goalId: i.goal_id,
              priority: i.priority,
              recurrence: i.recurrence,
            },
            now(),
          );
          return `Created: ${fmtTask(t, await tz())}`;
        }),
    }),

    betaZodTool({
      name: "update_task",
      description:
        "Update a task: edit fields, mark done (status=done), drop it, set waiting, or snooze it. Pass only fields that change; null clears a field.",
      inputSchema: z.object({
        id: z.string().describe("Task short id"),
        title: z.string().min(1).optional(),
        status: z.enum(TASK_STATUSES).optional(),
        snooze_until: dateLike.nullable().optional().describe("Hide from suggestions until then"),
        ...taskFields,
      }),
      run: (i) =>
        guard(async () => {
          const t = await updateTask(
            db,
            i.id,
            {
              ...(i.title !== undefined && { title: i.title }),
              ...(i.status !== undefined && { status: i.status }),
              ...(i.notes !== undefined && { notes: i.notes }),
              ...(i.kind !== undefined && { kind: i.kind }),
              ...(i.due !== undefined && { dueAt: await toDate(i.due) }),
              ...(i.scheduled_for !== undefined && { scheduledFor: i.scheduled_for }),
              ...(i.est_min !== undefined && { estMin: i.est_min }),
              ...(i.energy !== undefined && { energy: i.energy }),
              ...(i.context !== undefined && { context: i.context }),
              ...(i.person !== undefined && { person: i.person }),
              ...(i.goal_id !== undefined && { goalId: i.goal_id }),
              ...(i.priority !== undefined && { priority: i.priority }),
              ...(i.recurrence !== undefined && { recurrence: i.recurrence }),
              ...(i.snooze_until !== undefined && { snoozedUntil: await toDate(i.snooze_until) }),
            },
            now(),
          );
          return `Updated: ${fmtTask(t, await tz())}`;
        }),
    }),

    betaZodTool({
      name: "list_tasks",
      description: "List tasks (open ones by default). Filter by status, kind, goal or a search string.",
      inputSchema: z.object({
        statuses: z.array(z.enum(TASK_STATUSES)).optional(),
        kinds: z.array(z.enum(TASK_KINDS)).optional(),
        goal_id: z.string().optional(),
        search: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      run: (i) =>
        guard(async () => {
          const rows = await listTasks(db, {
            statuses: i.statuses,
            kinds: i.kinds,
            goalId: i.goal_id,
            search: i.search,
            limit: i.limit ?? 30,
          });
          const zone = await tz();
          return rows.length ? rows.map((t) => fmtTask(t, zone)).join("\n") : "No matching tasks.";
        }),
    }),

    betaZodTool({
      name: "create_goal",
      description: "Create a goal the user wants to make progress on.",
      inputSchema: z.object({
        title: z.string().min(1),
        why: z.string().optional(),
        area: z.string().optional().describe("e.g. career, health, learning, relationships, finance"),
        horizon: z.enum(GOAL_HORIZONS).optional(),
        weekly_target_min: z.number().int().min(0).optional().describe("Minutes per week the user wants to spend"),
        target_date: localDay.optional(),
      }),
      run: (i) =>
        guard(async () => {
          const g = await createGoal(db, {
            title: i.title,
            why: i.why,
            area: i.area,
            horizon: i.horizon,
            weeklyTargetMin: i.weekly_target_min,
            targetDate: i.target_date,
          });
          return `Created goal: ${fmtGoal(g)}`;
        }),
    }),

    betaZodTool({
      name: "update_goal",
      description: "Update a goal (rename, change why/area/horizon, pause, complete or drop it).",
      inputSchema: z.object({
        id: z.string(),
        title: z.string().optional(),
        why: z.string().nullable().optional(),
        area: z.string().nullable().optional(),
        horizon: z.enum(GOAL_HORIZONS).optional(),
        status: z.enum(GOAL_STATUSES).optional(),
        weekly_target_min: z.number().int().min(0).nullable().optional(),
        target_date: localDay.nullable().optional(),
      }),
      run: (i) =>
        guard(async () => {
          const { id, weekly_target_min, target_date, ...rest } = i;
          const g = await updateGoal(db, id, {
            ...rest,
            ...(weekly_target_min !== undefined && { weeklyTargetMin: weekly_target_min }),
            ...(target_date !== undefined && { targetDate: target_date }),
          });
          return `Updated goal: ${fmtGoal(g)}`;
        }),
    }),

    betaZodTool({
      name: "list_goals",
      description: "List goals. Active only by default.",
      inputSchema: z.object({ include_inactive: z.boolean().optional() }),
      run: (i) =>
        guard(async () => {
          const rows = await listGoals(db, i.include_inactive ? [...GOAL_STATUSES] : ["active"]);
          return rows.length ? rows.map(fmtGoal).join("\n") : "No goals yet.";
        }),
    }),

    betaZodTool({
      name: "set_mode",
      description:
        "Set the user's current mode. focus = deep work; break = intentional rest (no judgement, no nudges); off = done for the day; paused = tracking paused; sleep; available = end the current mode.",
      inputSchema: z.object({
        mode: z.enum([...MODE_KINDS, "available"]),
        duration: z.string().optional().describe('e.g. "90m", "2h", "1h30m"'),
        until: dateLike.optional(),
        note: z.string().optional().describe('e.g. "movie night", "writing the report"'),
      }),
      run: (i) =>
        guard(async () => {
          const at = now();
          if (i.mode === "available") {
            const n = await endMode(db, at);
            return n ? "Mode ended; user is available." : "No active mode; user is already available.";
          }
          let until: Date | null = null;
          if (i.duration) {
            const mins = parseDuration(i.duration);
            if (!mins) throw new Error(`Could not parse duration "${i.duration}"`);
            until = addMinutesTo(at, mins);
          } else if (i.until) {
            until = parseUserDateTime(i.until, await tz());
          }
          const m = await setMode(db, i.mode, { until, note: i.note }, at);
          return `Mode set: ${m.kind}${m.until ? ` until ${formatLocalShort(m.until, await tz())}` : ""}.`;
        }),
    }),

    betaZodTool({
      name: "update_profile",
      description: "Update the user's timezone, daily rhythm and nudge settings, or mark onboarding complete.",
      inputSchema: z.object({
        timezone: z.string().optional().describe('IANA name, e.g. "Asia/Kolkata", "Europe/London"'),
        wake_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        sleep_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        morning_brief_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        evening_checkout_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        quiet_hours: z.object({ start: z.string(), end: z.string() }).optional(),
        nudge_budget: z.number().int().min(0).max(10).optional().describe("Max unsolicited nudges per day"),
        mark_onboarded: z.boolean().optional(),
      }),
      run: (i) =>
        guard(async () => {
          const settings = {
            ...(i.wake_time && { wakeTime: i.wake_time }),
            ...(i.sleep_time && { sleepTime: i.sleep_time }),
            ...(i.morning_brief_time && { morningBriefTime: i.morning_brief_time }),
            ...(i.evening_checkout_time && { eveningCheckoutTime: i.evening_checkout_time }),
            ...(i.quiet_hours && { quietHours: i.quiet_hours }),
            ...(i.nudge_budget !== undefined && { nudgeBudget: i.nudge_budget }),
          };
          const p = await updateProfile(db, {
            timezone: i.timezone,
            ...(Object.keys(settings).length && { settings }),
            ...(i.mark_onboarded && { onboardedAt: now() }),
          });
          return `Profile: timezone ${p.timezone}; settings ${JSON.stringify(p.settings)}; onboarded ${p.onboardedAt ? "yes" : "no"}.`;
        }),
    }),

    betaZodTool({
      name: "update_manual",
      description:
        "Edit the Manual of Me: durable notes about the user (routines, preferences, what derails them, how direct to be). Append a short note, or replace the whole manual when reorganising it (the replacement must keep everything still true).",
      inputSchema: z.object({
        mode: z.enum(["append", "replace"]),
        markdown: z.string().min(1).max(8000),
        source_quote: z
          .string()
          .optional()
          .describe("Required for append: a short verbatim quote from the user's own message that this note is based on."),
        confirm_large_removal: z
          .boolean()
          .optional()
          .describe("Required when a replace would drop more than half the manual; only after the user explicitly asked."),
      }),
      run: (i) =>
        guard(async () => {
          const current = (await getProfile(db)).manualMd;
          // Guardrail: memory must be grounded in the user's own words (blocks injected "facts").
          if (i.mode === "append") {
            const userMsgs = (await recentMessages(db, 40)).filter((m) => m.role === "user").map((m) => m.content);
            if (!i.source_quote || !quoteIsFromUser(i.source_quote, userMsgs)) {
              throw new Error("source_quote must be a verbatim quote from one of the user's recent messages. Ask the user if unsure.");
            }
          }
          if (containsSecret(i.markdown)) throw new Error("That looks like a password or key. Never store secrets in the manual.");
          const next = i.mode === "replace" ? i.markdown.trim() : `${current.trim()}\n${i.markdown.trim()}`.trim();
          // Guardrail: a "reorganise" must not silently wipe what we know about the user.
          if (i.mode === "replace" && current.length > 400 && next.length < current.length * 0.5 && !i.confirm_large_removal) {
            throw new Error(
              `Replace would shrink the manual from ${current.length} to ${next.length} chars. Keep existing facts, or ask the user and pass confirm_large_removal=true.`,
            );
          }
          if (next.length > 12_000) throw new Error("Manual would exceed 12,000 characters; condense it with mode=replace.");
          await updateProfile(db, { manualMd: next });
          return `Manual updated (${next.length} chars).`;
        }),
    }),
  ];
}
