/**
 * Domain tools for the conversation agent. Every write to the user's data goes through here.
 * Tool results are compact text the model can quote back; ids are 8-char short ids.
 */
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import {
  MEMORY_KINDS,
  conversationAround,
  currentMemories,
  decideMemory,
  pendingMemories,
  editMemory,
  remember,
  resolveMemoryId,
  retireMemory,
} from "@steward/core";
import { deadlineRisks, getOutlook, renderOutlook } from "@steward/core";
import { attachSchedule, buildSchedule, hhmmToMinute, minuteToHHmm, parseClockRange, pinBlock, renderSchedule, reschedule, unpinBlock } from "@steward/core";
import { addHabit, archiveHabit, clearHabitForDay, formatHabit, listHabits, refreshTodayAfterHabitChange, updateHabit } from "@steward/core";
import {
  RECALL_RATINGS,
  dropRecallCard,
  dueRecallCards,
  formatInterval,
  getRecallCard,
  leechRecallCards,
  learningItems,
  recallStatus,
  reviewRecallCard,
  rewriteRecallCard,
  splitRecallCard,
} from "@steward/core";
import { answerSupported, givesAnswerAway, validateCards } from "./recall-cards.ts";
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
  NOTE_KINDS,
  notes,
  MATTER_TYPES,
  addFeed,
  listFeeds,
  removeFeed,
  proposeApproval,
  validateBlocks,
  computeWeekMetrics,
  listInsights,
  localDate,
  nextWeekStart,
  renderWeek,
  respondInsight,
  saveWeeklyPlan,
  weekStartOf,
  weeklyPlanFor,
  LEARNING_ITEM_STATUSES,
  LEARNING_ITEM_TYPES,
  addLearningItem,
  createTrack,
  learningOverview,
  listLearningItems,
  listTracks,
  milestoneReadyToClose,
  updateLearningItem,
  updateTrack,
  untrusted,
  CATEGORY_IDS,
  CATEGORIES,
  activitySummary,
  renderActivity,
  setCategory,
  addMinutesTo,
  buildDayContext,
  createNote,
  freeOptions,
  localToDate,
  renderDay,
  saveCheckIn,
  savePlan,
  searchConversation,
  searchSummaries,
  searchNotes,
  updateNote,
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
  resolveGoalId,
  resolveTaskId,
} from "@steward/core";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { type OpsContext, opsTools } from "./tools-ops.ts";
import { CALENDAR_PROPOSAL_TOOLS, CALENDAR_READ_TOOLS, type CalendarAccess, calendarTools } from "./tools-calendar.ts";
import { reminderTools } from "./tools-reminders.ts";
import { watchTools } from "./tools-watch.ts";
import { type WebAccess, webTools } from "./tools-web.ts";
import { routineTools } from "./tools-routines.ts";
import { type AppsAccess, appsTools } from "./tools-apps.ts";
import type { AppTrustCheck } from "./app-trust.ts";
import { PEOPLE_READ_TOOLS, peopleTools } from "./tools-people.ts";
import { type OnProgress, stepLabel } from "./progress.ts";
import { type BackgroundRun, NOT_FOR_BACKGROUND, observeToolResult, overlapsUntrusted } from "./background.ts";
import { type TasksAccess, taskTools } from "./tools-tasks.ts";

export interface ToolContext {
  db: DB;
  now: () => Date;
  /** Save a link to learn from (server-side safe fetch + metadata). */
  capture?: (url: string, opts: { note?: string; trackId?: string }) => Promise<string>;
  /** Research and save up to 3 suggested resources for a track (isolated web-search pipeline). */
  recommend?: (trackId: string) => Promise<string>;
  /** Semantic memory (pgvector), when an embedder is configured. */
  semantic?: {
    search: (query: string, kinds?: Array<"note" | "learning" | "message">) => Promise<Array<{ kind: string; refId: string; similarity: number; title: string; text: string; createdAt: Date }>>;
    relatedToNote: (noteId: string) => Promise<Array<{ kind: string; refId: string; similarity: number; title: string; text: string; createdAt: Date }>>;
  };
  /** Ask the user to approve an action outside Steward (sends the approval request with buttons). */
  requestApproval?: (approvalId: string, summary: string) => Promise<void>;
  /** Server abilities for the ops tools (rituals, approvals, limits, health, sign-in link): tools-ops.ts. */
  ops?: OpsContext;
  /** Google Calendar access for the calendar tools (sync, write scope, Steward-tag check). */
  calendar?: CalendarAccess;
  /** Called after every tool call (name, succeeded, duration): the agent's per-turn trace. */
  onToolCall?: (name: string, ok: boolean, ms?: number) => void;
  /** Live progress for the dashboard (progress.ts): each call's start and finish, label only, never arguments or output. */
  onProgress?: OnProgress;
  /** Exa search and Firecrawl page reading (tools-web.ts), when their keys are set. */
  web?: WebAccess;
  /** Connected apps' MCP servers (tools-apps.ts); their tools are added by agent.ts, never over MCP. */
  apps?: AppsAccess;
  /** Connected apps' per-call trust check for this turn (app-trust.ts). Absent = every unchecked call asks. */
  appTrust?: AppTrustCheck;
  /** Background tasks and schedules (tools-tasks.ts): the server's task engine. */
  tasks?: TasksAccess;
  /**
   * Set when this is a background task run (background.ts), not a chat turn: NOT_FOR_BACKGROUND tools
   * refuse, quotes must come from the task's stored owner words, and memories, routines and notes are
   * saved without a quote, tagged with the task.
   */
  background?: BackgroundRun;
}

/**
 * The owner's own words that quote checks accept: their recent chat messages, or in a background run
 * only the task's stored request (nobody is there to say anything new).
 */
export async function ownerMessages(ctx: Pick<ToolContext, "db" | "background">, limit = 40): Promise<Array<{ id: number | null; content: string; createdAt: Date | null }>> {
  if (ctx.background) return [{ id: ctx.background.sourceMessageId, content: ctx.background.ownerQuote, createdAt: null }];
  return (await recentMessages(ctx.db, limit)).filter((m) => m.role === "user").map((m) => ({ id: Number(m.id), content: m.content, createdAt: m.createdAt }));
}

/** The error for a quote that isn't the owner's own words (names the rule that applies in a run). */
export function quoteRefusal(ctx: Pick<ToolContext, "background">, field: string, chatText: string): Error {
  return new Error(
    ctx.background
      ? `In a background task, ${field} must be part of the owner's original request ("${ctx.background.ownerQuote.slice(0, 300)}"), quoted verbatim. This needs their own words: say in your result what they should confirm.`
      : chatText,
  );
}

/** Message ids (chat) of the owner messages that contain the quote. */
export const quoteSources = (msgs: Array<{ id: number | null; content: string }>, quote: string) =>
  msgs.filter((m) => m.id !== null && quoteIsFromUser(quote, [m.content])).map((m) => m.id as number);

/** betaZodTool, keeping the zod schema so the same tools can be served over MCP. */
export function defineTool<S extends z.ZodObject>(def: Parameters<typeof betaZodTool<S>>[0]) {
  return Object.assign(betaZodTool(def), { zodSchema: def.inputSchema });
}

/** Tools that only read. Everything else changes data. */
export const READ_ONLY_TOOLS = new Set([
  "list_tasks", "list_goals", "get_day", "free_options", "recall", "learning_status", "week_review", "time_report", "list_insights",
  "list_feeds", "find_related", "read_conversation", ...CALENDAR_READ_TOOLS,
  "recall_status", "quiz_next", "quiz_check", "schedule_outlook",
  "list_approvals", "list_nudges", "usage_report", "recent_actions", "connection_status", "list_reminders",
  "watch_list",
  "list_habits",
  "list_routines", "get_routine",
  "list_connected_apps", "app_tools_search",
  ...PEOPLE_READ_TOOLS, // list_people, person, meeting_brief
  "task_status", "list_schedules",
]);

/**
 * Never served over MCP: memory writes must be grounded in the user's own words in *this*
 * conversation, and an MCP client (a coding agent reading repos and web pages) can't vouch for that.
 */
export const NOT_FOR_MCP = new Set([
  "update_manual", "save_note", "update_note", "respond_insight", "update_profile", "propose_focus_blocks", "remember", "retire_memory", ...CALENDAR_PROPOSAL_TOOLS,
  // Owner conversation only: outside actions, money, sign-in, memory, and messages to the user's phone.
  "decide_approval", "set_spending_limits", "dashboard_link", "restore_memory", "run_ritual",
  "set_reminder", "cancel_reminder", // schedule or stop messages to the user's phone
  "watch_add", "watch_remove", // standing instructions for the reflective heartbeat: owner's own words only
  "edit_memory", "move_reminder", "set_chat_model",
  "web_search", "read_link", // spend the user's web-data credits and pull outside text in: owner's chat only
  "save_routine", "update_routine", "archive_routine", "pattern_to_manual", // change what the agent does later / the Manual of Me: owner's own words only
  "list_connected_apps", "app_tools_search", "app_call", // connected apps (and every mcp__* tool, see isAppToolName) are the owner's chat only
  "import_birthdays_from_memory", // reads memories; applying needs the user's own words
  // background work runs with the owner's stored words as its permission and spends their budget: owner's chat only
  "start_task", "stop_task", "create_schedule", "update_schedule", "pause_schedule", "resume_schedule", "archive_schedule", "run_schedule_now",
]);

/** Turn thrown errors into tool errors the model can read and recover from. */
export async function guard(fn: () => Promise<string>): Promise<string> {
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

/** Step ids for live progress: unique per process, so tools from several `withAudit` calls never clash. */
let stepSeq = 0;

/** Guardrail: every tool call is written to the audit log (tool_calls), success or failure. */
export function withAudit<T extends { name: string; run: (input: never, ...rest: never[]) => unknown }>(
  db: DB,
  tools: T[],
  onCall?: ToolContext["onToolCall"],
  onProgress?: ToolContext["onProgress"],
  /** Background run (background.ts): NOT_FOR_BACKGROUND tools refuse; outside output is noted for `fromUntrusted`. */
  background?: BackgroundRun,
): T[] {
  for (const t of tools) {
    const inner = t.run.bind(t) as (input: unknown, ...rest: unknown[]) => Promise<unknown>;
    // The definition stays in the list (the tools → system prefix matches chat's, so a run reads chat's cache); the call refuses.
    const run =
      background && NOT_FOR_BACKGROUND.has(t.name)
        ? async () => {
            throw new ToolError(`Error: ${t.name} isn't available in a background task. Say in your result what the owner should do in chat instead.`);
          }
        : background
          ? async (input: unknown, ...rest: unknown[]) => {
              const result = await inner(input, ...rest);
              observeToolResult(background, t.name, result);
              return result;
            }
          : inner;
    (t as { run: unknown }).run = async (input: unknown, ...rest: unknown[]) => {
      // Progress carries the tool's name and a fixed label only: never `input` or the result.
      const step = onProgress && { id: `s${++stepSeq}`, tool: t.name, label: stepLabel(t.name) };
      if (step) onProgress({ kind: "step", ...step, status: "running" });
      const started = performance.now();
      const finish = (ok: boolean) => {
        const ms = Math.round(performance.now() - started);
        onCall?.(t.name, ok, ms);
        if (step) onProgress({ kind: "step", ...step, status: ok ? "ok" : "error", ms });
      };
      try {
        const result = await run(input, ...rest);
        finish(true);
        await logToolCall(db, t.name, input, true, typeof result === "string" ? result : JSON.stringify(result));
        return result;
      } catch (err) {
        finish(false);
        await logToolCall(db, t.name, input, false, err instanceof Error ? err.message : String(err)).catch(() => {});
        throw err;
      }
    };
  }
  return tools;
}

export function buildTools(ctx: ToolContext) {
  return withAudit(
    ctx.db,
    [...domainTools(ctx), ...opsTools(ctx), ...calendarTools(ctx), ...reminderTools(ctx), ...watchTools(ctx), ...webTools(ctx), ...routineTools(ctx), ...peopleTools(ctx), ...appsTools(ctx), ...taskTools(ctx)],
    ctx.onToolCall,
    ctx.onProgress,
    ctx.background,
  );
}

function domainTools(ctx: ToolContext) {
  const { db, now, capture, recommend, requestApproval, semantic, background } = ctx;
  const tz = async () => (await getProfile(db)).timezone;
  const toDate = async (v: string | null | undefined) =>
    v === undefined ? undefined : v === null ? null : parseUserDateTime(v, await tz());

  return [
    defineTool({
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

    defineTool({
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

    defineTool({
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

    defineTool({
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

    defineTool({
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

    defineTool({
      name: "list_goals",
      description: "List goals. Active only by default.",
      inputSchema: z.object({ include_inactive: z.boolean().optional() }),
      run: (i) =>
        guard(async () => {
          const rows = await listGoals(db, i.include_inactive ? [...GOAL_STATUSES] : ["active"]);
          return rows.length ? rows.map(fmtGoal).join("\n") : "No goals yet.";
        }),
    }),

    defineTool({
      name: "set_mode",
      description:
        "Set the user's current mode. focus = deep work; break = intentional rest (no judgement, no nudges); off = done for the day; paused = tracking paused; sleep; available = end the current mode.",
      inputSchema: z.object({
        mode: z.enum([...MODE_KINDS, "available"]),
        duration: z.string().optional().describe('e.g. "90m", "2h", "1h30m"'),
        until: dateLike.optional(),
        note: z.string().optional().describe('e.g. "movie night", "writing the report"'),
        task_id: z.string().optional().describe("For focus: the task it's for (counts toward its goal)"),
        goal_id: z.string().optional().describe("For focus: the goal it's for"),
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
          const m = await setMode(
            db,
            i.mode,
            {
              until,
              note: i.note,
              taskId: i.task_id ? await resolveTaskId(db, i.task_id) : null,
              goalId: i.goal_id ? await resolveGoalId(db, i.goal_id) : null,
            },
            at,
          );
          return `Mode set: ${m.kind}${m.until ? ` until ${formatLocalShort(m.until, await tz())}` : ""}.`;
        }),
    }),

    defineTool({
      name: "update_profile",
      description: "Update the user's name, timezone, daily rhythm and nudge settings, or mark onboarding complete.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(60).optional().describe("What to call the user (as they asked to be called)"),
        timezone: z.string().optional().describe('IANA name, e.g. "Asia/Kolkata", "Europe/London"'),
        wake_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        sleep_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        morning_brief_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        evening_checkout_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
        quiet_hours: z.object({ start: z.string(), end: z.string() }).optional(),
        nudge_budget: z.number().int().min(0).max(10).optional().describe("Max unsolicited nudges per day"),
        reflective_checkins: z.boolean().optional().describe("Reflective check-ins on/off (a cheap model looks at what changed and the watch list a few times a day)"),
        max_checkins_per_day: z.number().int().min(1).max(6).optional(),
        meeting_prep_minutes: z.number().int().min(0).max(240).optional().describe("Send a meeting brief this many minutes before meetings with other people; 0 = off"),
        meeting_prep_web: z.boolean().optional().describe("Add a few web highlights about an attendee's company to meeting briefs (needs Exa)"),
        mark_onboarded: z.boolean().optional(),
      }),
      run: (i) =>
        guard(async () => {
          const settings = {
            ...(i.name && { displayName: i.name }),
            ...(i.wake_time && { wakeTime: i.wake_time }),
            ...(i.sleep_time && { sleepTime: i.sleep_time }),
            ...(i.morning_brief_time && { morningBriefTime: i.morning_brief_time }),
            ...(i.evening_checkout_time && { eveningCheckoutTime: i.evening_checkout_time }),
            ...(i.quiet_hours && { quietHours: i.quiet_hours }),
            ...(i.nudge_budget !== undefined && { nudgeBudget: i.nudge_budget }),
            ...(i.reflective_checkins !== undefined && { reflectiveCheckins: i.reflective_checkins }),
            ...(i.max_checkins_per_day !== undefined && { maxBeatsPerDay: i.max_checkins_per_day }),
            ...(i.meeting_prep_minutes !== undefined && { meetingPrepMinutes: i.meeting_prep_minutes }),
            ...(i.meeting_prep_web !== undefined && { meetingPrepWeb: i.meeting_prep_web }),
          };
          const p = await updateProfile(db, {
            timezone: i.timezone,
            ...(Object.keys(settings).length && { settings }),
            ...(i.mark_onboarded && { onboardedAt: now() }),
          });
          return `Profile: timezone ${p.timezone}; settings ${JSON.stringify(p.settings)}; onboarded ${p.onboardedAt ? "yes" : "no"}.`;
        }),
    }),

    defineTool({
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
            const userMsgs = (await ownerMessages(ctx)).map((m) => m.content);
            if (!i.source_quote || !quoteIsFromUser(i.source_quote, userMsgs)) {
              throw quoteRefusal(ctx, "source_quote", "source_quote must be a verbatim quote from one of the user's recent messages. Ask the user if unsure.");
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

    defineTool({
      name: "remember",
      description:
        "Remember one durable thing about the user (a fact, preference, person in their life, routine or upcoming plan), so it's in every future conversation. Use when the user tells you something about themselves worth keeping, or asks you to remember it. One short sentence per memory. To correct something you remember, pass replaces_id (the old one is kept in the archive). Ideas and decisions go in save_note instead.",
      inputSchema: z.object({
        text: z.string().min(3).max(300).describe('Third person, specific: "Prefers calls after 4pm", "Sister Priya lives in Pune"'),
        kind: z.enum(MEMORY_KINDS),
        source_quote: z.string().describe("A short verbatim quote from the user's own recent message this is based on"),
        replaces_id: z.string().optional().describe("Id of the current memory this corrects"),
        until: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/)
          .optional()
          .describe("For temporary facts and plans: when it stops being true, local YYYY-MM-DD (end of that day) or YYYY-MM-DDTHH:mm for an exact time"),
      }),
      run: (i) =>
        guard(async () => {
          const expiresAt = i.until ? localToDate(i.until.slice(0, 10), i.until.slice(11, 16) || "23:59", await tz()) : null;
          if (background) {
            // Background task (owner decision): saved confirmed without a quote, tagged with the task, flagged when it repeats outside text.
            const r = await remember(
              db,
              { text: i.text, kind: i.kind, source: "task", replaces: i.replaces_id, expiresAt, agentTaskId: background.taskId, fromUntrusted: overlapsUntrusted(i.text, background.seen) },
              now(),
            );
            if (r.outcome !== "reinforced") background.saved.memories++;
            return r.outcome === "reinforced"
              ? `Already remembered (${shortId(r.memory.id)}).`
              : `Remembered ${shortId(r.memory.id)} (saved by this task; the owner can retire it on the Memory page): ${r.memory.text}`;
          }
          const userMsgs = (await recentMessages(db, 40)).filter((m) => m.role === "user");
          // Guardrail: memory must be grounded in the user's own words (blocks injected "facts").
          if (!quoteIsFromUser(i.source_quote, userMsgs.map((m) => m.content))) {
            throw new Error("source_quote must be a verbatim quote from one of the user's recent messages. Ask the user if unsure.");
          }
          const sourceIds = userMsgs.filter((m) => quoteIsFromUser(i.source_quote, [m.content])).map((m) => Number(m.id));
          const r = await remember(
            db,
            {
              text: i.text,
              kind: i.kind,
              source: "stated",
              quote: i.source_quote,
              sourceMessageIds: sourceIds,
              replaces: i.replaces_id,
              expiresAt,
            },
            now(),
          );
          return r.outcome === "reinforced"
            ? `Already remembered (${shortId(r.memory.id)}); noted again (×${r.memory.evidenceCount}).`
            : r.outcome === "replaced"
              ? `Updated: ${shortId(r.memory.id)} "${r.memory.text}" replaces "${r.replaced?.text}".`
              : `Remembered ${shortId(r.memory.id)}: ${r.memory.text}`;
        }),
    }),

    defineTool({
      name: "edit_memory",
      description:
        "Change a current memory in place when the user corrects it: its wording, kind, or when it stops being true (\"that's valid until the 19th at 5:30\", \"it's permanent now\"). Needs a verbatim quote from the user's own recent message. The old wording stays in the archive.",
      inputSchema: z.object({
        id: z.string(),
        text: z.string().min(3).max(300).optional().describe("New wording (third person, one sentence)"),
        kind: z.enum(MEMORY_KINDS).optional(),
        until: z
          .string()
          .regex(/^(\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?|none)$/)
          .optional()
          .describe('When it stops being true: local YYYY-MM-DD (end of that day) or YYYY-MM-DDTHH:mm; "none" = no end date'),
        source_quote: z.string().describe("A short verbatim quote from the user's own recent message asking for this change"),
      }),
      run: (i) =>
        guard(async () => {
          if (i.text === undefined && i.kind === undefined && i.until === undefined) throw new Error("Nothing to change.");
          const userMsgs = background ? [] : (await recentMessages(db, 40)).filter((m) => m.role === "user");
          // Same guardrail as remember: a memory changes only on the user's own words (a background task: tagged instead).
          if (!background && !quoteIsFromUser(i.source_quote, userMsgs.map((m) => m.content))) {
            throw new Error("source_quote must be a verbatim quote from one of the user's recent messages. Ask the user if unsure.");
          }
          const id = await resolveMemoryId(db, i.id);
          const old = (await currentMemories(db, now())).find((m) => m.id === id);
          if (!old) throw new Error("Only a current memory can be edited (restore_memory brings back an archived one).");
          const expiresAt =
            i.until === undefined ? undefined : i.until === "none" ? null : localToDate(i.until.slice(0, 10), i.until.slice(11, 16) || "23:59", await tz());
          if (i.text !== undefined && i.text.trim() !== old.text) {
            const r = await remember(
              db,
              background
                ? {
                    text: i.text,
                    kind: i.kind ?? old.kind,
                    source: "task",
                    replaces: id,
                    expiresAt: expiresAt === undefined ? old.expiresAt : expiresAt,
                    agentTaskId: background.taskId,
                    fromUntrusted: overlapsUntrusted(i.text, background.seen),
                  }
                : {
                    text: i.text,
                    kind: i.kind ?? old.kind,
                    source: "stated",
                    quote: i.source_quote,
                    sourceMessageIds: userMsgs.filter((m) => quoteIsFromUser(i.source_quote, [m.content])).map((m) => Number(m.id)),
                    replaces: id,
                    expiresAt: expiresAt === undefined ? old.expiresAt : expiresAt,
                  },
              now(),
            );
            if (background && r.outcome !== "reinforced") background.saved.memories++;
            return `Updated: ${shortId(r.memory.id)} "${r.memory.text}"${r.memory.expiresAt ? ` (until ${formatLocalShort(r.memory.expiresAt, await tz())})` : ""} replaces "${old.text}".`;
          }
          const m = await editMemory(db, id, { ...(i.kind && { kind: i.kind }), ...(expiresAt !== undefined && { expiresAt }) }, now());
          return `Updated ${shortId(m.id)} "${m.text}": ${m.kind}${m.expiresAt ? `, until ${formatLocalShort(m.expiresAt, await tz())}` : ", no end date"}.`;
        }),
    }),

    defineTool({
      name: "retire_memory",
      description: "Stop remembering something about the user because it's no longer true or they asked you to forget it. It moves to the archive (never deleted). Only on the user's say-so.",
      inputSchema: z.object({ id: z.string(), reason: z.enum(["outdated", "wrong", "user"]) }),
      run: (i) =>
        guard(async () => {
          const r = await retireMemory(db, i.id, i.reason, now());
          return `Retired: "${r.text}" (${i.reason}).`;
        }),
    }),

    // ---------- Day planning ----------
    defineTool({
      name: "get_day",
      description: "Today's calendar, free gaps, current plan, what's done, what's due, waiting-on items and neglected goals.",
      inputSchema: z.object({}),
      run: () => guard(async () => renderDay(await buildDayContext(db, now()))),
    }),

    defineTool({
      name: "replan_day",
      description:
        "Save a new version of today's plan (max 3 priorities, optional queue). Use when the user's day changes ('lost the morning', 'meeting got moved') or they ask to (re)plan.",
      inputSchema: z.object({
        priorities: z
          .array(z.object({ task_id: z.string().optional(), title: z.string(), why: z.string().optional() }))
          .min(1)
          .max(3),
        queue: z.array(z.object({ task_id: z.string().optional(), title: z.string() })).max(10).optional(),
        rationale: z.string().optional(),
      }),
      run: (i) =>
        guard(async () => {
          const ctx = await buildDayContext(db, now());
          const resolve = (id?: string) => (id ? ctx.ranked.find((t) => t.id.startsWith(id.toLowerCase()))?.id : undefined);
          const plan = await savePlan(db, ctx.day, {
            priorities: i.priorities.map((p) => ({ taskId: resolve(p.task_id), title: p.title, why: p.why })),
            queue: (i.queue ?? []).map((q) => ({ taskId: resolve(q.task_id), title: q.title })),
            rationale: i.rationale,
          });
          // The timetable follows from the priorities (deterministic scheduler: pace, energy, buffers).
          const schedule = await buildSchedule(db, { ...ctx, plan });
          await attachSchedule(db, plan.id, schedule);
          return `Saved plan v${plan.version} for ${plan.date}: ${plan.priorities.map((p, n) => `${n + 1}. ${p.title}`).join("  ")}\nTimetable:\n${renderSchedule(schedule, ctx.minuteNow) || "nothing fits in the time left today"}`;
        }),
    }),

    defineTool({
      name: "reshuffle_day",
      description:
        "Rebuild the rest of today's timetable from now, keeping the same priorities: after a meeting ran over, a small slip, or they ask to reshuffle. If they lost a big chunk of the day ('lost the morning'), fewer priorities are needed: use replan_day instead. Returns the new timetable to tell them (changes and what no longer fits).",
      inputSchema: z.object({ reason: z.string().max(200).optional() }),
      run: (i) =>
        guard(async () => {
          const ctx = await buildDayContext(db, now());
          if (!ctx.plan) throw new Error("There's no plan for today yet: make one with replan_day first.");
          const { schedule } = await reschedule(db, ctx, `reshuffled${i.reason ? `: ${i.reason}` : ""}`);
          return renderSchedule(schedule, ctx.minuteNow) || "Nothing fits in the time left today.";
        }),
    }),

    defineTool({
      name: "pin_block",
      description:
        "Pin something to a fixed time today ('put the gym at 6', 'move the proposal to 3pm', 'lunch at 1:30', 'keep 4–5pm free'). Pinned blocks never move on reshuffles; the rest of the day flows around them. Pinning the same task/title again moves it. A bare hour means the daytime one: before wake time it's pm ('6' → 18:00), and a morning hour that has already passed becomes pm. Returns the new timetable and any warnings (e.g. it overlaps a calendar event) to tell the user.",
      inputSchema: z.object({
        title: z.string().max(200).optional().describe("What to pin, e.g. 'Gym'. Optional with task_id."),
        task_id: z.string().optional(),
        learning_item_id: z.string().optional(),
        time: z.string().describe('Start time today: "18:00", "6pm", "6", "1:30", or a range like "4–5pm" / "16:00-17:30"'),
        minutes: z.number().int().min(5).max(720).optional().describe("Length; default: the task's estimate at the user's pace, else 60"),
        keep_free: z.boolean().optional().describe("Protect the time as an empty block (nothing gets scheduled in it)"),
      }),
      run: (i) =>
        guard(async () => {
          const ctx = await buildDayContext(db, now());
          const s = ctx.profile.settings;
          const range = parseClockRange(i.time, { minuteNow: ctx.minuteNow, wake: hhmmToMinute(s.wakeTime), sleep: hhmmToMinute(s.sleepTime) });
          if (!range) throw new Error(`Couldn't read "${i.time}" as a time. Use e.g. "18:00", "6pm" or "4-5pm".`);
          const r = await pinBlock(db, ctx, {
            title: i.title,
            taskId: i.task_id,
            learningItemId: i.learning_item_id,
            start: range.start,
            minutes: i.minutes ?? (range.end !== undefined ? range.end - range.start : undefined),
            keepFree: i.keep_free,
          });
          const span = `${minuteToHHmm(r.pin.startMin)}–${minuteToHHmm(r.pin.startMin + r.pin.minutes)}`;
          return [
            `Pinned ${r.pin.keepFree ? "free time" : `"${r.pin.title}"`} ${span}${r.moved ? ` (moved from ${minuteToHHmm(r.moved.startMin)})` : ""}.`,
            `Timetable:\n${renderSchedule(r.schedule, ctx.minuteNow) || "nothing else fits in the time left today"}`,
            ...r.warnings.map((w) => `Warning: ${w}`),
          ].join("\n");
        }),
    }),

    defineTool({
      name: "unpin_block",
      description: "Unpin a block from today's timetable (by pin id, task id or title) so it can move again; rebuilds the rest of the day and returns the new timetable.",
      inputSchema: z.object({ pin_id: z.string().optional(), task_id: z.string().optional(), title: z.string().optional() }),
      run: (i) =>
        guard(async () => {
          if (!i.pin_id && !i.task_id && !i.title) throw new Error("Say which pin: a title or task id.");
          const ctx = await buildDayContext(db, now());
          const r = await unpinBlock(db, ctx, { pinId: i.pin_id, taskId: i.task_id, title: i.title });
          return `Unpinned "${r.pin.title}".\nTimetable:\n${renderSchedule(r.schedule, ctx.minuteNow) || "nothing fits in the time left today"}`;
        }),
    }),

    defineTool({
      name: "schedule_outlook",
      description:
        "The next 7 days: today's committed timetable plus a tentative plan for each later day (built in code from deadlines, estimates × pace and free calendar time), what won't fit before its deadline, and deadline risk per task (on track / at risk / won't fit). Later days are tentative and not on the calendar. Use for 'what does my week look like', 'when will I get to X', 'can I make the deadline'.",
      inputSchema: z.object({}),
      run: () =>
        guard(async () => {
          const ctx = await buildDayContext(db, now());
          const [outlook, risks] = await Promise.all([getOutlook(db, ctx), deadlineRisks(db, ctx)]);
          return renderOutlook(outlook, risks, ctx.tz);
        }),
    }),

    defineTool({
      name: "free_options",
      description: "Options for a window of free time: best-fitting task, time on a neglected goal, and intentional rest.",
      inputSchema: z.object({ minutes: z.number().int().min(5).max(480), energy: z.enum(ENERGY_LEVELS).optional() }),
      run: (i) =>
        guard(async () => {
          const opts = freeOptions(await buildDayContext(db, now()), i.minutes, i.energy);
          return opts
            .map((o) =>
              o.kind === "task"
                ? `• task ${shortId(o.task.id)} "${o.task.title}" (${o.minutes}m): ${o.reason}`
                : o.kind === "goal"
                  ? `• goal ${shortId(o.goal.id)} "${o.goal.title}" (${o.minutes}m): ${o.reason}`
                  : `• rest (${o.minutes}m): ${o.reason}`,
            )
            .join("\n");
        }),
    }),

    defineTool({
      name: "save_check_in",
      description: "Record the morning or evening check-in: energy/mood 1-5 and a short summary (wins, blockers, carry-overs).",
      inputSchema: z.object({
        kind: z.enum(["morning", "evening"]),
        energy: z.number().int().min(1).max(5).optional(),
        mood: z.number().int().min(1).max(5).optional(),
        summary: z.string().min(1).max(2000),
      }),
      run: (i) =>
        guard(async () => {
          const ctx = await buildDayContext(db, now());
          await saveCheckIn(db, { date: ctx.day, kind: i.kind, energy: i.energy, mood: i.mood, text: i.summary });
          return `Saved ${i.kind} check-in for ${ctx.day}.`;
        }),
    }),

    // ---------- Time tracking ----------
    defineTool({
      name: "time_report",
      description:
        "How the user's time actually went on a day (from their Mac and iPhone): minutes by category, top apps/sites, untracked periods, intentional vs unplanned leisure.",
      inputSchema: z.object({ date: localDay.optional().describe("Defaults to today") }),
      run: (i) =>
        guard(async () => {
          const p = await getProfile(db);
          const ctx = await buildDayContext(db, now());
          const day = i.date ?? ctx.day;
          const s =
            day === ctx.day
              ? ctx.activity
              : await activitySummary(db, { day, tz: p.timezone, now: now(), wake: p.settings.wakeTime, sleep: p.settings.sleepTime });
          const top = s.top.slice(0, 8).map((t) => `${t.name} ${t.minutes}m (${t.category ?? "uncategorised"})`).join(", ");
          return `${renderActivity(s)}${top ? `\nTop: ${top}` : ""}`;
        }),
    }),

    defineTool({
      name: "recategorize",
      description:
        "Change how an app or website is categorised in time tracking, when the user says so (e.g. 'count youtube.com as learning'). Applies to past and future activity.",
      inputSchema: z.object({
        field: z.enum(["app", "domain"]),
        value: z.string().min(1).describe("Exact app name, iOS bundle id, or domain like www.youtube.com"),
        category: z.enum(CATEGORY_IDS as [string, ...string[]]),
      }),
      run: (i) =>
        guard(async () => {
          const n = await setCategory(db, { field: i.field, value: i.value }, i.category as (typeof CATEGORY_IDS)[number]);
          return `${i.value} now counts as ${CATEGORIES[i.category as keyof typeof CATEGORIES].label} (${n} past blocks updated).`;
        }),
    }),

    // ---------- Learning ----------
    defineTool({
      name: "learning_status",
      description: "The user's learning tracks (roadmap milestones with indexes), active queue, backlog, suggestions awaiting approval, and items awaiting a takeaway.",
      inputSchema: z.object({}),
      run: () =>
        guard(async () => {
          const o = await learningOverview(db, now());
          const queue = await listLearningItems(db, { statuses: ["in_progress", "queued", "suggested"], limit: 40 });
          const lines: string[] = [];
          for (const t of o.tracks) {
            lines.push(`Track ${shortId(t.id)} "${t.title}"${t.why ? ` (why: ${t.why})` : ""} · ${t.queued} queued, ${t.backlog} in backlog, ${t.doneThisWeek} done this week`);
            t.roadmap.forEach((m, i) => lines.push(`  ${i}. [${m.done ? "x" : " "}] ${m.title}${i === t.currentMilestone ? " ← current" : ""}`));
            for (const it of queue.filter((q) => q.trackId === t.id)) {
              lines.push(
                `  • ${it.status} ${shortId(it.id)} ${it.type}: ${it.title}${it.estMin ? ` (${it.estMin}m)` : ""}${it.milestoneIndex !== null ? ` · milestone ${it.milestoneIndex}` : ""}${it.status === "in_progress" && it.sessionGoal ? ` · session goal: ${it.sessionGoal}` : ""}`,
              );
            }
          }
          if (!o.tracks.length) lines.push("No active learning tracks yet.");
          if (o.untriaged) lines.push(`Untriaged backlog (no track): ${o.untriaged} items`);
          if (o.staleBacklog) lines.push(`Backlog items older than 30 days: ${o.staleBacklog}`);
          if (o.awaitingTakeaway.length) lines.push(`Awaiting takeaway: ${o.awaitingTakeaway.map((i) => `${shortId(i.id)} "${i.title}"`).join(", ")}`);
          lines.push(`Finished this week: ${o.finishedThisWeek}`);
          return lines.join("\n");
        }),
    }),

    defineTool({
      name: "create_track",
      description:
        "Create a learning track with a roadmap of 3-8 milestones. Propose the roadmap to the user in chat first and create it only after they agree. Max 3 active tracks.",
      inputSchema: z.object({
        title: z.string().min(1).max(120),
        why: z.string().max(400).optional(),
        goal_id: z.string().optional(),
        milestones: z.array(z.string().min(1).max(160)).min(1).max(12),
      }),
      run: (i) =>
        guard(async () => {
          const t = await createTrack(db, { title: i.title, why: i.why, goalId: i.goal_id, milestones: i.milestones });
          return `Created track ${shortId(t.id)} "${t.title}" with ${t.roadmap.length} milestones.`;
        }),
    }),

    defineTool({
      name: "update_track",
      description: "Edit a learning track: rename, change why/goal, pause/finish/reactivate, replace or add milestones, tick milestones done (0-based indexes from learning_status).",
      inputSchema: z.object({
        id: z.string(),
        title: z.string().optional(),
        why: z.string().nullable().optional(),
        status: z.enum(["active", "paused", "done", "dropped"]).optional(),
        goal_id: z.string().nullable().optional(),
        milestones: z.array(z.string()).optional(),
        add_milestones: z.array(z.string()).optional(),
        complete_milestones: z.array(z.number().int().min(0)).optional(),
        reopen_milestones: z.array(z.number().int().min(0)).optional(),
      }),
      run: (i) =>
        guard(async () => {
          const t = await updateTrack(db, i.id, {
            title: i.title,
            why: i.why,
            status: i.status,
            goalId: i.goal_id,
            milestones: i.milestones,
            addMilestones: i.add_milestones,
            completeMilestones: i.complete_milestones,
            reopenMilestones: i.reopen_milestones,
          });
          return `Track ${shortId(t.id)} "${t.title}" (${t.status}): ${t.roadmap.filter((m) => m.done).length}/${t.roadmap.length} milestones done.`;
        }),
    }),

    defineTool({
      name: "save_link",
      description: "Save a link (article, video, course, repo, paper…) to the learning queue. Fetches its title and length. Use for any URL the user wants to learn from later.",
      inputSchema: z.object({ url: z.string().url(), note: z.string().max(500).optional(), track_id: z.string().optional() }),
      run: (i) =>
        guard(async () => {
          if (!capture) throw new Error("link saving is not available here");
          return capture(i.url, { note: i.note, trackId: i.track_id });
        }),
    }),

    defineTool({
      name: "add_learning_item",
      description: "Add something to learn that has no link (a book, a course name, a project idea).",
      inputSchema: z.object({
        title: z.string().min(1).max(300),
        type: z.enum(LEARNING_ITEM_TYPES),
        est_min: z.number().int().min(1).max(10_000).optional(),
        track_id: z.string().optional(),
        note: z.string().max(500).optional(),
      }),
      run: (i) =>
        guard(async () => {
          const r = await addLearningItem(db, { title: i.title, type: i.type, estMin: i.est_min, trackId: i.track_id, note: i.note }, now());
          return `Added ${r.item.type} ${shortId(r.item.id)} "${r.item.title}" → ${r.placement}${r.placement === "backlog" && i.track_id ? " (that track's queue is full)" : ""}.`;
        }),
    }),

    defineTool({
      name: "update_learning_item",
      description:
        "Update a learning item: start it (in_progress), finish it (done), move it to the queue or backlog, drop it, accept/reject a suggestion (queued/rejected), change its track or roadmap milestone, or record the user's takeaway and 1-5 rating.",
      inputSchema: z.object({
        id: z.string(),
        status: z.enum(LEARNING_ITEM_STATUSES).optional(),
        track_id: z.string().nullable().optional(),
        takeaway: z.string().max(1000).optional(),
        takeaway_quote: z.string().optional().describe("Required with takeaway: a verbatim quote from the user's message it's based on"),
        rating: z.number().int().min(1).max(5).optional(),
        est_min: z.number().int().min(1).optional(),
        milestone_index: z.number().int().min(0).nullable().optional().describe("0-based roadmap milestone this item serves (from learning_status)"),
        recall_question: z
          .string()
          .max(300)
          .optional()
          .describe("Optional, with takeaway: the question the recall card should ask (usually the item's first check question)"),
      }),
      run: (i) =>
        guard(async () => {
          if (i.takeaway) {
            const userMsgs = (await ownerMessages(ctx)).map((m) => m.content);
            if (!i.takeaway_quote || !quoteIsFromUser(i.takeaway_quote, userMsgs)) {
              throw quoteRefusal(ctx, "takeaway_quote", "takeaway_quote must be a verbatim quote from the user's recent messages.");
            }
          }
          const it = await updateLearningItem(
            db,
            i.id,
            {
              status: i.status,
              trackId: i.track_id,
              takeaway: i.takeaway,
              rating: i.rating,
              estMin: i.est_min,
              milestoneIndex: i.milestone_index,
              recallQuestion: i.recall_question,
            },
            now(),
          );
          const offer = i.status === "done" ? await milestoneReadyToClose(db, it.id) : null;
          return `${shortId(it.id)} "${it.title}" → ${it.status}${it.takeaway ? ` · takeaway saved` : ""}${
            offer
              ? `\nNothing else is open for milestone ${offer.index} "${offer.title}" of track ${shortId(offer.trackId)}: ask the user whether to mark it done (update_track complete_milestones).`
              : ""
          }`;
        }),
    }),

    defineTool({
      name: "quiz_next",
      description:
        "Start or continue a spaced-recall quiz in the conversation (\"quiz me\"): returns the next due card's question and id, never the answer. Ask the user the question, wait for their answer, then call quiz_check.",
      inputSchema: z.object({ skip: z.array(z.string()).max(20).optional().describe("Card ids already asked in this quiz") }),
      run: (i) =>
        guard(async () => {
          const skip = (i.skip ?? []).map((s) => s.toLowerCase());
          const last = skip.length ? await getRecallCard(db, skip.at(-1)!).catch(() => null) : null;
          const due = (await dueRecallCards(db, now(), 20 + skip.length, { avoidItemId: last?.learningItemId })).filter((c) => !skip.some((s) => c.id.startsWith(s)));
          if (!due.length) return "No cards are due right now (or today's review cap is reached). Nice work.";
          const c = due[0]!;
          return `Card ${shortId(c.id)} (${due.length} due${c.trackTitle ? `, track ${c.trackTitle}` : ""}): ${c.prompt}`;
        }),
    }),

    defineTool({
      name: "quiz_check",
      description: "After the user has answered a quiz question: returns the card's stored answer (their own takeaway) so you can compare kindly and say what they got right or missed. Then call quiz_grade.",
      inputSchema: z.object({ card_id: z.string() }),
      run: (i) =>
        guard(async () => {
          const c = await getRecallCard(db, i.card_id);
          return `Their saved answer: ${c.answer}`;
        }),
    }),

    defineTool({
      name: "quiz_grade",
      description:
        "Schedule a quiz card's next review from how well the user recalled it: again (forgot), hard (struggled), good (got it), easy (instant). Use the user's own self-rating if they gave one; otherwise judge from their answer vs. the saved one.",
      inputSchema: z.object({ card_id: z.string(), rating: z.enum(RECALL_RATINGS) }),
      run: (i) =>
        guard(async () => {
          const r = await reviewRecallCard(db, i.card_id, i.rating, now());
          return r.leech
            ? `Graded ${i.rating}. This card has now slipped ${Number(r.card.fsrs.lapses ?? 0)} times, so it is paused as a leech. Offer the user: rewrite it (one clearer, focused question), split it into 2 smaller cards, or drop it (quiz_fix).`
            : `Graded ${i.rating}. Next review in ${formatInterval(r.intervalDays)}.`;
        }),
    }),

    defineTool({
      name: "quiz_fix",
      description:
        "Fix a recall card that keeps slipping (a leech, listed by recall_status) or that the user wants changed: rewrite (new question, optionally a new answer; restarts its schedule), split (2-3 smaller cards, each one idea; the original is retired) or drop (retire it for good). Answers must come from the user's own takeaway. Agree the wording with the user first.",
      inputSchema: z.object({
        card_id: z.string(),
        action: z.enum(["rewrite", "split", "drop"]),
        prompt: z.string().max(300).optional().describe("rewrite: the new question"),
        answer: z.string().max(400).optional().describe("rewrite: a new short answer (optional; defaults to the current one)"),
        parts: z.array(z.object({ prompt: z.string().max(300), answer: z.string().max(400) })).max(3).optional().describe("split: the smaller cards"),
      }),
      run: (i) =>
        guard(async () => {
          const at = now();
          const card = await getRecallCard(db, i.card_id);
          if (i.action === "drop") {
            await dropRecallCard(db, card.id, at);
            return `Dropped card ${shortId(card.id)}. It won't be asked again.`;
          }
          const [item] = await db.select().from(learningItems).where(eq(learningItems.id, card.learningItemId));
          const source = `${item?.takeaway ?? ""}\n${card.answer}`;
          if (i.action === "rewrite") {
            if (!i.prompt?.trim()) throw new Error("rewrite needs the new question in prompt.");
            const answer = i.answer?.trim() || card.answer;
            if (i.answer?.trim() && !answerSupported(answer, source)) throw new Error("The answer must come from the user's takeaway (no new names, numbers or facts).");
            if (givesAnswerAway(i.prompt, answer)) throw new Error("The question gives the answer away; make it something to recall.");
            const row = await rewriteRecallCard(db, card.id, { prompt: i.prompt, answer }, at);
            return `Rewrote card ${shortId(row.id)}: "${row.prompt}". First asked again tomorrow.`;
          }
          const parts = validateCards((i.parts ?? []).map((p, n) => ({ lens: `part${n}`, ...p })), source, [card.prompt]);
          if (parts.length < 2) throw new Error("A split needs at least 2 cards whose answers come from the takeaway and whose questions don't give the answer away.");
          const made = await splitRecallCard(db, card.id, parts, at);
          return `Split card ${shortId(card.id)} into ${made.length}: ${made.map((c) => `${shortId(c.id)} "${c.prompt}"`).join("; ")}. First asked tomorrow.`;
        }),
    }),

    defineTool({
      name: "recall_status",
      description:
        "Spaced-repetition review of the user's takeaways: how many recall cards are due, retention per track, and the weakest topics. To review, the user sends /quiz (or uses the Review deck on the Learning page).",
      inputSchema: z.object({}),
      run: () =>
        guard(async () => {
          const at = now();
          const s = await recallStatus(db, at);
          if (!s.total) return "No recall cards yet. Each saved takeaway becomes one.";
          const pct = (r: number | null) => (r === null ? "not reviewed yet" : `${Math.round(r * 100)}% estimated recall`);
          const truly = (r: number | null, n: number) => (r === null ? "" : `, ${Math.round(r * 100)}% of ${n} reviews remembered (30 days)`);
          const lines = [
            `${s.due} of ${s.total} cards due now${s.suspended ? ` (${s.suspended} suspended)` : ""}.${!s.due && s.nextDueAt ? ` Next due in ${formatInterval((s.nextDueAt.getTime() - at.getTime()) / 86_400_000)}.` : ""}`,
            `Today: ${s.reviewedToday} reviewed, ${s.leftToday} more allowed by the daily cap of ${s.dailyCap}. Target retention ${Math.round(s.desiredRetention * 100)}%.`,
            `Overall: ${pct(s.retention)}, about ${s.retained.toFixed(1)} cards' worth retained${truly(s.trueRetention, s.reviews30)}.`,
            ...s.tracks.map(
              (t) => `Track ${t.trackTitle ? `"${t.trackTitle}"` : "(no track)"}: ${t.cards} cards, ${t.due} due, ${pct(t.retention)}, ${t.retained.toFixed(1)} retained${truly(t.trueRetention, t.reviews30)}`,
            ),
          ];
          if (s.weakest.length) lines.push(`Weakest: ${s.weakest.map((w) => `"${w.itemTitle}" ${Math.round(w.retention * 100)}%${w.lapses ? ` (${w.lapses} lapses)` : ""}`).join("; ")}`);
          if (s.leeches) {
            const leeches = await leechRecallCards(db);
            lines.push(`Paused leeches (offer rewrite / split / drop with quiz_fix): ${leeches.map((l) => `${shortId(l.id)} "${l.prompt}" (${l.lapses} lapses, from "${l.itemTitle}")`).join("; ")}`);
          }
          return lines.join("\n");
        }),
    }),

    defineTool({
      name: "suggest_next",
      description:
        "Research (web search) and save up to 3 suggested resources for a learning track's next milestone. They wait for the user's approval. Use when the user asks what to learn next or the queue for a track is empty.",
      inputSchema: z.object({ track_id: z.string() }),
      run: (i) =>
        guard(async () => {
          if (!recommend) throw new Error("recommendations are not available here");
          return untrusted("web research", await recommend(i.track_id));
        }),
    }),

    // ---------- Reviews & insights ----------
    defineTool({
      name: "week_review",
      description: "Exact numbers for a week: time by kind and category, plan follow-through, promises kept, goal focus time, learning, nudge effectiveness, leisure peaks. Defaults to the current week.",
      inputSchema: z.object({ week_start: localDay.optional().describe("Any date in the week; defaults to this week") }),
      run: (i) =>
        guard(async () => {
          const p = await getProfile(db);
          const ws = weekStartOf(i.week_start ?? localDate(now(), p.timezone), p.settings.weekStartsOn);
          return renderWeek(await computeWeekMetrics(db, ws, now()));
        }),
    }),

    defineTool({
      name: "set_week_priorities",
      description: "Save the user's agreed priorities (max 3) for this week or next week. Use after the user accepts or edits the weekly review's proposal.",
      inputSchema: z.object({
        week: z.enum(["this", "next"]),
        priorities: z.array(z.object({ title: z.string().min(1), why: z.string().optional(), goal_id: z.string().optional() })).min(1).max(3),
      }),
      run: (i) =>
        guard(async () => {
          const p = await getProfile(db);
          const thisWeek = weekStartOf(localDate(now(), p.timezone), p.settings.weekStartsOn);
          const ws = i.week === "this" ? thisWeek : nextWeekStart(thisWeek);
          const prev = await weeklyPlanFor(db, ws);
          const plan = await saveWeeklyPlan(db, ws, {
            priorities: i.priorities.map((x) => ({ title: x.title, why: x.why, goalId: x.goal_id })),
            accepted: true,
            reviewId: prev?.reviewId,
          });
          return `Week of ${plan.weekStart}: ${plan.priorities.map((x, n) => `${n + 1}. ${x.title}`).join("  ")} (agreed)`;
        }),
    }),

    defineTool({
      name: "respond_insight",
      description:
        "Confirm or reject a suggested memory (something Steward noticed about the user, shown as a suggestion), or retire a current memory that's no longer true. Only on the user's say-so.",
      inputSchema: z.object({ id: z.string(), action: z.enum(["confirm", "reject", "retire"]) }),
      run: (i) =>
        guard(async () => {
          const r = i.action === "retire" ? await retireMemory(db, i.id, "user", now()) : await decideMemory(db, i.id, i.action, now());
          return `Memory "${r.text}" → ${r.status === "expired" ? "retired" : r.status}`;
        }),
    }),

    defineTool({
      name: "list_insights",
      description: "Memories about the user: suggestions waiting for confirmation, and current confirmed ones (with ids).",
      inputSchema: z.object({}),
      run: () =>
        guard(async () => {
          const [pending, current] = await Promise.all([pendingMemories(db), currentMemories(db, now())]);
          const line = (x: (typeof current)[number]) =>
            `• ${shortId(x.id)} (${x.kind}) ${x.text}${x.evidenceCount > 1 ? ` ×${x.evidenceCount}` : ""}${x.expiresAt ? ` until ${x.expiresAt.toISOString().slice(0, 10)}` : ""}${x.evidence ? ` (evidence: ${x.evidence})` : ""}`;
          const out = [
            pending.length ? `Waiting for the user's OK:\n${pending.map(line).join("\n")}` : "",
            current.length ? `Current:\n${current.map(line).join("\n")}` : "",
          ].filter(Boolean);
          return out.join("\n\n") || "No memories yet.";
        }),
    }),

    defineTool({
      name: "mute_nudge_type",
      description: "Turn a kind of proactive nudge off or back on (due_soon, follow_up, free_gap, plan_slipping, goal_neglected, drift, learning_stalled, deadline_risk, keep_in_touch, meeting_prep, heartbeat). High-impact items still get through.",
      inputSchema: z.object({ type: z.enum(MATTER_TYPES), muted: z.boolean() }),
      run: (i) =>
        guard(async () => {
          const p = await getProfile(db);
          const set = new Set(p.settings.mutedNudgeTypes);
          if (i.muted) set.add(i.type);
          else set.delete(i.type);
          await updateProfile(db, { settings: { mutedNudgeTypes: [...set] } });
          return `${i.type} nudges ${i.muted ? "muted" : "back on"}. Muted now: ${[...set].join(", ") || "none"}.`;
        }),
    }),

    // ---------- Calendar time-blocking (needs approval) ----------
    defineTool({
      name: "propose_focus_blocks",
      description:
        "Propose focus blocks to add to the user's Google Calendar (e.g. for today's priorities). Nothing is written until the user approves the request. Blocks must fit free time; use get_day first. Times are user-local YYYY-MM-DDTHH:mm.",
      inputSchema: z.object({
        blocks: z
          .array(z.object({ title: z.string().min(1).max(120), start: dateLike, end: dateLike, task_id: z.string().optional() }))
          .min(1)
          .max(6),
      }),
      run: (i) =>
        guard(async () => {
          if (!requestApproval) throw new Error("time-blocking isn't available here");
          const zone = await tz();
          const blocks = i.blocks.map((b) => ({
            title: b.title,
            start: parseUserDateTime(b.start, zone).toISOString(),
            end: parseUserDateTime(b.end, zone).toISOString(),
            ...(b.task_id && { taskId: b.task_id }),
          }));
          const problem = validateBlocks(await buildDayContext(db, now()), blocks);
          if (problem) throw new Error(problem);
          const summary = `Add ${blocks.length} focus block${blocks.length > 1 ? "s" : ""} to your calendar:\n${blocks.map((b) => `• ${formatLocalShort(new Date(b.start), zone)}–${formatLocalShort(new Date(b.end), zone).slice(-5)} ${b.title}`).join("\n")}`;
          const a = await proposeApproval(db, { kind: "calendar_blocks", summary, payload: { blocks } }, now());
          await requestApproval(a.id, summary);
          return `Approval requested (${shortId(a.id)}). Nothing is on the calendar until the user taps Approve.`;
        }),
    }),

    // ---------- Discovery sources ----------
    defineTool({
      name: "add_feed",
      description:
        "Add a discovery source for the weekly digest: an RSS/Atom feed URL (blogs, arXiv lists, Hacker News, YouTube channel feeds like https://www.youtube.com/feeds/videos.xml?channel_id=…). Optionally tie it to a learning track.",
      inputSchema: z.object({ url: z.string().url(), title: z.string().max(120).optional(), track_id: z.string().optional() }),
      run: (i) =>
        guard(async () => {
          const f = await addFeed(db, { url: i.url, title: i.title, trackId: i.track_id });
          return `Added source ${shortId(f.id)} "${f.title}". New items feed the weekly digest.`;
        }),
    }),
    defineTool({
      name: "list_feeds",
      description: "The user's discovery sources for the weekly digest, with last fetch status.",
      inputSchema: z.object({}),
      run: () =>
        guard(async () => {
          const all = await listFeeds(db);
          return all.length
            ? all.map((f) => `• ${shortId(f.id)} ${f.title} (${f.url})${f.lastError ? ` ⚠ ${f.lastError}` : ""}`).join("\n")
            : "No sources yet.";
        }),
    }),
    defineTool({
      name: "remove_feed",
      description: "Remove a discovery source.",
      inputSchema: z.object({ id: z.string() }),
      run: (i) => guard(async () => (await removeFeed(db, i.id), "Source removed.")),
    }),

    // ---------- Second brain ----------
    defineTool({
      name: "save_note",
      description:
        "Save a thought, idea, decision (with its rationale: why it was made), learning, question or reference to the user's second brain. Use when the user shares something worth remembering that isn't a task.",
      inputSchema: z.object({
        kind: z.enum(NOTE_KINDS),
        title: z.string().min(1).max(200),
        body: z.string().max(6000).optional(),
        rationale: z.string().max(3000).optional().describe("For decisions: why"),
        tags: z.array(z.string()).max(8).optional(),
        goal_id: z.string().optional(),
        source_quote: z.string().describe("A short verbatim quote from the user's own message this note is based on"),
        replaces_id: z.string().optional().describe("When the user changed their mind: the note this supersedes (kept in the archive, linked)"),
      }),
      run: (i) =>
        guard(async () => {
          if (!background) {
            const userMsgs = (await recentMessages(db, 40)).filter((m) => m.role === "user").map((m) => m.content);
            if (!quoteIsFromUser(i.source_quote, userMsgs)) {
              throw new Error("source_quote must be a verbatim quote from one of the user's recent messages.");
            }
          }
          if (containsSecret(`${i.body ?? ""} ${i.title}`)) throw new Error("That looks like a password or key; not stored.");
          const n = await createNote(db, {
            kind: i.kind,
            title: i.title,
            body: i.body,
            rationale: i.rationale,
            tags: i.tags,
            goalId: i.goal_id,
            // Background task (owner decision): no quote; tagged with the task, flagged when it repeats outside text.
            ...(background && {
              source: "task",
              agentTaskId: background.taskId,
              fromUntrusted: overlapsUntrusted(`${i.title} ${i.body ?? ""} ${i.rationale ?? ""}`, background.seen),
            }),
          }, now());
          if (background) background.saved.notes++;
          if (i.replaces_id) await updateNote(db, i.replaces_id, { archived: true, archivedReason: "superseded", supersededBy: n.id });
          return `Saved ${n.kind} ${shortId(n.id)}: ${n.title}${n.tags.length ? ` #${n.tags.join(" #")}` : ""}${i.replaces_id ? ` (replaces ${i.replaces_id.slice(0, 8)}, now archived)` : ""}`;
        }),
    }),

    defineTool({
      name: "recall",
      description:
        "Search the second brain (notes, ideas, decisions with rationale) AND past conversations. Use for 'what did I think about X', 'why did I decide Y', 'that idea from last month'. Supports words, \"quoted phrases\", OR and -exclusions.",
      inputSchema: z.object({
        query: z.string().describe("Keywords; may be empty when filtering by tag/kind/date"),
        kinds: z.array(z.enum(NOTE_KINDS)).optional(),
        tag: z.string().optional(),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Local date YYYY-MM-DD"),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Local date YYYY-MM-DD (inclusive)"),
      }),
      run: (i) =>
        guard(async () => {
          const zone = await tz();
          const from = i.from ? localToDate(i.from, "00:00", zone) : undefined;
          const to = i.to ? localToDate(i.to, "23:59", zone) : undefined;
          const [found, convo, meaning, summaries] = await Promise.all([
            searchNotes(db, i.query, { kinds: i.kinds, tag: i.tag, from, to }),
            searchConversation(db, i.query, { from, to }),
            // Hybrid: also search by meaning (finds "that tutoring idea" even if you wrote "teach kids maths").
            semantic && i.query.trim() && !i.tag ? semantic.search(i.query).catch(() => []) : Promise.resolve([]),
            i.kinds?.length || i.tag ? Promise.resolve([]) : searchSummaries(db, i.query, { from, to, limit: 3 }),
          ]);
          const lines: string[] = [];
          const seen = new Set(found.map((f) => f.note.id));
          for (const { note } of found) {
            lines.push(
              `• ${note.kind} ${shortId(note.id)} [${formatLocalShort(note.createdAt, zone)}] ${note.title}${note.body ? `: ${note.body.slice(0, 300)}` : ""}${note.rationale ? ` | why: ${note.rationale.slice(0, 300)}` : ""}${note.tags.length ? ` #${note.tags.join(" #")}` : ""}`,
            );
          }
          for (const m of convo) lines.push(`• chat #${m.id} (${m.role}) [${formatLocalShort(m.createdAt, zone)}]: ${m.snippet}`);
          for (const s of summaries) lines.push(`• ${s.kind === "day" ? `day summary ${s.day}` : "conversation checkpoint"} (messages #${s.fromMessageId}–#${s.toMessageId}): ${s.snippet}`);
          for (const h of meaning) {
            if ((h.kind === "note" && seen.has(h.refId)) || (from && h.createdAt < from) || (to && h.createdAt > to)) continue;
            lines.push(`• related by meaning (${Math.round(h.similarity * 100)}%) [${formatLocalShort(h.createdAt, zone)}] ${h.title}${h.text ? `: ${h.text.slice(0, 240)}` : ""}`);
          }
          return lines.length ? lines.join("\n") : "Nothing found. Try other words or a wider date range.";
        }),
    }),

    defineTool({
      name: "find_related",
      description:
        "Find ideas, decisions, takeaways and past thoughts related by meaning to a note (by id) or to a piece of text. Use to connect ideas across projects, or when the user asks what else they've thought about something.",
      inputSchema: z.object({ note_id: z.string().optional(), text: z.string().max(2000).optional() }),
      run: (i) =>
        guard(async () => {
          if (!semantic) throw new Error("Semantic memory is off (turn it on under Connectors → Semantic memory). Use recall for keyword search.");
          if (!i.note_id && !i.text) throw new Error("Give a note_id or some text.");
          const zone = await tz();
          const hits = i.note_id
            ? await semantic.relatedToNote((await db.select({ id: notes.id }).from(notes).where(sql`${notes.id}::text like ${i.note_id.toLowerCase() + "%"}`).limit(1))[0]?.id ?? i.note_id)
            : await semantic.search(i.text!);
          return hits.length
            ? hits.map((h) => `• ${Math.round(h.similarity * 100)}% ${h.title} [${formatLocalShort(h.createdAt, zone)}]${h.text ? `: ${h.text.slice(0, 200)}` : ""} (${h.kind} ${h.refId.slice(0, 8)})`).join("\n")
            : "Nothing clearly related yet.";
        }),
    }),

    defineTool({
      name: "read_conversation",
      description: "Read the conversation around a past message (ids appear as #123 in recall results), to see exactly what was said and its context.",
      inputSchema: z.object({ message_id: z.number().int().positive(), around: z.number().int().min(1).max(10).optional() }),
      run: (i) =>
        guard(async () => {
          const zone = await tz();
          const rows = await conversationAround(db, i.message_id, i.around ?? 4);
          return rows.length
            ? rows.map((m) => `#${m.id} ${m.role} [${formatLocalShort(m.createdAt, zone)}]: ${m.content.slice(0, 700)}`).join("\n")
            : "No messages around that id.";
        }),
    }),

    defineTool({
      name: "update_note",
      description: "Edit a note, link it to a goal or a task created from it, or archive it.",
      inputSchema: z.object({
        id: z.string(),
        title: z.string().optional(),
        body: z.string().optional(),
        rationale: z.string().nullable().optional(),
        tags: z.array(z.string()).optional(),
        goal_id: z.string().nullable().optional(),
        task_id: z.string().nullable().optional(),
        archived: z.boolean().optional(),
      }),
      run: (i) =>
        guard(async () => {
          const { id, goal_id, task_id, ...rest } = i;
          const n = await updateNote(db, id, {
            ...rest,
            ...(goal_id !== undefined && { goalId: goal_id }),
            ...(task_id !== undefined && { taskId: task_id }),
          });
          return `Updated ${n.kind} ${shortId(n.id)}: ${n.title}${n.archived ? " (archived)" : ""}`;
        }),
    }),

    // ---------- Habits (soft recurring items in the timetable; writes allowed over MCP: they only shape the user's own day) ----------
    ...habitTools(db, now),
  ];
}

const hhmmField = z.string().regex(/^\d{2}:\d{2}$/).describe("24-hour local time HH:mm");
const habitFields = {
  days: z.string().optional().describe('"daily" (default) | "weekdays" | "weekends" | "weekly:MO,WE,FR"'),
  ideal_time: hhmmField.nullable().optional().describe("When it ideally happens, HH:mm"),
  window_start: hhmmField.nullable().optional().describe("Earliest start, HH:mm (default: wake time)"),
  window_end: hhmmField.nullable().optional().describe("Latest end, HH:mm (default: bedtime)"),
  min_minutes: z.number().int().min(5).max(240).optional().describe("Shortest worthwhile session"),
  max_minutes: z.number().int().min(5).max(240).optional().describe("Full session when there's room"),
  energy: z.enum(ENERGY_LEVELS).optional(),
};
type HabitFields = { days?: string; ideal_time?: string | null; window_start?: string | null; window_end?: string | null; min_minutes?: number; max_minutes?: number; energy?: (typeof ENERGY_LEVELS)[number] };
const habitInput = (i: HabitFields) => ({
  ...(i.days !== undefined && { days: i.days }),
  ...(i.ideal_time !== undefined && { idealTime: i.ideal_time }),
  ...(i.window_start !== undefined && { windowStart: i.window_start }),
  ...(i.window_end !== undefined && { windowEnd: i.window_end }),
  ...(i.min_minutes !== undefined && { minMin: i.min_minutes }),
  ...(i.max_minutes !== undefined && { maxMin: i.max_minutes }),
  ...(i.energy !== undefined && { energy: i.energy }),
});

function habitTools(db: DB, now: () => Date) {
  const tz = async () => (await getProfile(db)).timezone;
  /** Rebuild today's timetable if there is one, and say so. */
  const applied = async (reason: string) => {
    const s = await refreshTodayAfterHabitChange(db, now(), reason);
    return s ? "Today's timetable was rebuilt." : "It shows up in the timetable from the next plan.";
  };
  return [
    defineTool({
      name: "add_habit",
      description:
        "Add a habit: a soft recurring block (exercise, reading, meditation) on given days, placed near its ideal time inside its window, shortened toward the minimum or quietly skipped when the day is full. No streaks. Priorities and deadlines always come first.",
      inputSchema: z.object({ title: z.string().min(1).max(200), ...habitFields }),
      run: (i) =>
        guard(async () => {
          const h = await addHabit(db, { title: i.title, ...habitInput(i) }, now());
          return `Added habit: ${formatHabit(h)}. ${await applied(`habit added: "${h.title}"`)}`;
        }),
    }),
    defineTool({
      name: "update_habit",
      description: "Change a habit (title, days, times, minutes, energy) or pause/resume it (active).",
      inputSchema: z.object({ id: z.string(), title: z.string().min(1).max(200).optional(), active: z.boolean().optional(), ...habitFields }),
      run: (i) =>
        guard(async () => {
          const h = await updateHabit(db, i.id, { ...(i.title !== undefined && { title: i.title }), ...(i.active !== undefined && { active: i.active }), ...habitInput(i) }, now());
          return `Updated habit: ${formatHabit(h)}. ${await applied(`habit changed: "${h.title}"`)}`;
        }),
    }),
    defineTool({
      name: "archive_habit",
      description: "Archive a habit the user no longer wants (it stops being scheduled; nothing is deleted).",
      inputSchema: z.object({ id: z.string() }),
      run: (i) =>
        guard(async () => {
          const h = await archiveHabit(db, i.id, now());
          return `Archived habit "${h.title}". ${await applied(`habit archived: "${h.title}"`)}`;
        }),
    }),
    defineTool({
      name: "habit_today",
      description:
        "The user already did a habit today, or wants to skip it today: take it off today's timetable (as=done or skipped). as=undo puts it back. Nothing is counted; there are no streaks. Not for pausing a habit over several days (update_habit active=false).",
      inputSchema: z.object({ id: z.string(), as: z.enum(["done", "skipped", "undo"]) }),
      run: (i) =>
        guard(async () => {
          const at = now();
          const day = localDate(at, await tz());
          const h = await clearHabitForDay(db, i.id, day, i.as === "undo" ? null : i.as, at);
          const what = i.as === "done" ? `Marked "${h.title}" done for today` : i.as === "skipped" ? `Skipping "${h.title}" today` : `"${h.title}" is back on today's timetable`;
          return `${what}. ${await applied(`habit ${i.as} today: "${h.title}"`)}`;
        }),
    }),
    defineTool({
      name: "list_habits",
      description: "List the user's habits (active and paused; archived too with include_archived).",
      inputSchema: z.object({ include_archived: z.boolean().optional() }),
      run: (i) =>
        guard(async () => {
          const rows = await listHabits(db, { includeArchived: i.include_archived });
          return rows.length ? rows.map(formatHabit).join("\n") : "No habits yet.";
        }),
    }),
  ];
}
