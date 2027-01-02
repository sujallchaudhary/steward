/**
 * Background tasks and schedules in chat (engine: apps/server/src/tasks/engine.ts, reached through
 * ToolContext.tasks; data: core/services/{agent-tasks,schedules}.ts).
 *
 * - start_task / create_schedule / update_schedule / archive_schedule need the owner's verbatim words
 *   (`user_quote`): a task's or schedule's permissions in its runs are bound to them (the app trust
 *   check sees only those words), so they're stored as `ownerQuote`.
 * - Timing is structured ({kind: "once", at} or {kind: "recurring", repeat, time}) and checked in code
 *   (`normalizeTiming`); when it runs next is computed by `nextRunAfter`, never by the model.
 * - Classified in tools.ts: task_status / list_schedules are read-only; every write is NOT_FOR_MCP.
 *   Inside a background run the ones in NOT_FOR_BACKGROUND refuse (background.ts).
 */
import {
  type AgentTask,
  type AgentTaskInput,
  type Schedule,
  type Timing,
  archiveSchedule,
  createSchedule,
  formatLocalShort,
  getAgentTask,
  getProfile,
  getSchedule,
  listAgentTasks,
  listSchedules,
  nextRuns,
  pauseSchedule,
  quoteIsFromUser,
  resumeSchedule,
  shortId,
  updateSchedule,
} from "@steward/core";
import { z } from "zod";
import { type ToolContext, defineTool, guard, ownerMessages, quoteRefusal, quoteSources } from "./tools.ts";

/** What the chat tools need from the server's task engine. */
export interface TasksAccess {
  /** Create a task and queue it (owner-started). */
  launch(input: AgentTaskInput): Promise<AgentTask>;
  stop(idOrPrefix: string): Promise<AgentTask>;
  /** An owner-started run of a schedule now (doesn't move its next run). */
  runScheduleNow(idOrPrefix: string): Promise<AgentTask>;
}

/** Where the owner manages them in the dashboard. */
export const BACKGROUND_PAGE = "Background";

const usd = (n: number) => `$${n.toFixed(2)}`;
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

/** "every weekday at 20:00", "once on Mon 4 Jan 09:00" (code, from the stored timing). */
export function describeTiming(t: Timing, tz: string): string {
  if (t.kind === "once") return `once on ${formatLocalShort(new Date(t.at), tz)}`;
  const r = t.rule;
  const every = (unit: string, plural: string) => (r.interval > 1 ? `every ${r.interval} ${plural}` : `every ${unit}`);
  let when: string;
  switch (r.type) {
    case "daily":
      when = every("day", "days");
      break;
    case "weekly": {
      const workweek = r.weekdays.join(",") === "1,2,3,4,5";
      const days = workweek ? "Mon–Fri" : r.weekdays.map((d) => DAY_NAMES[d]).join(", ");
      when = r.interval > 1 ? `every ${r.interval} weeks on ${days}` : workweek ? "every weekday" : `every ${days}`;
      break;
    }
    case "monthly":
      when = `${r.interval > 1 ? `every ${r.interval} months` : "every month"} on the ${ordinal(r.monthDay)}`;
      break;
    case "monthly_last_day":
      when = `${r.interval > 1 ? `every ${r.interval} months` : "every month"} on the last day`;
      break;
    case "monthly_weekday":
      when = `${r.interval > 1 ? `every ${r.interval} months` : "every month"} on the ${r.weekOfMonth === 5 ? "last" : ordinal(r.weekOfMonth)} ${DAY_NAMES[r.weekday]}`;
      break;
  }
  return `${when} at ${t.time}`;
}

export function fmtSchedule(s: Schedule, tz: string): string {
  const next = nextRuns(s, 1)[0];
  const state = s.archivedAt ? "archived" : !s.active ? `paused${s.pausedReason ? ` (${s.pausedReason})` : ""}` : next ? `next ${formatLocalShort(next, tz)}` : "no more runs";
  const bits = [`${shortId(s.id)} · ${s.name}`, describeTiming(s.timing, tz), state, s.tier === "fast" ? "fast model" : "main model"];
  if (s.reportOnlyChanges) bits.push("only reports changes");
  if (s.estMonthlyUsd !== null) bits.push(`~${usd(s.estMonthlyUsd)}/month`);
  return bits.join(" · ");
}

export function fmtAgentTask(t: AgentTask, tz: string): string {
  const bits = [`${shortId(t.id)} · ${t.title}`, t.status === "waiting_approval" ? "waiting for your OK" : t.status];
  if (t.nowLine && (t.status === "working" || t.status === "waiting_approval")) bits.push(t.nowLine);
  if (t.finishedAt) bits.push(`finished ${formatLocalShort(t.finishedAt, tz)}`);
  else if (t.startedAt) bits.push(`started ${formatLocalShort(t.startedAt, tz)}`);
  if (t.costUsd > 0) bits.push(usd(t.costUsd));
  return bits.join(" · ");
}

const timingInput = z
  .object({
    kind: z.enum(["once", "recurring"]),
    at: z.string().max(40).optional().describe('kind=once: local date and time, YYYY-MM-DDTHH:mm'),
    repeat: z
      .string()
      .max(40)
      .optional()
      .describe('kind=recurring: "daily" | "weekdays" | "weekly:MO,TH" | "monthly:15" | "monthly:last" | "monthly:2TU" (add /N for every N, e.g. "weekly:MO/2")'),
    time: z.string().max(5).optional().describe('kind=recurring: local time HH:mm (24-hour)'),
  })
  .describe("When it runs, in the owner's local time");
type TimingInput = z.infer<typeof timingInput>;

/** The structured tool input as the engine's timing (checked by normalizeTiming in the service). */
const toTiming = (t: TimingInput) => (t.kind === "once" ? { kind: "once", at: t.at ?? "" } : { kind: "recurring", rule: t.repeat ?? "", time: t.time ?? "" });

const userQuote = z.string().min(3).max(2000).describe("The owner's own words in this conversation asking for this, quoted verbatim (the whole request)");

export function taskTools(ctx: ToolContext) {
  const { db, now, tasks } = ctx;
  const tz = async () => (await getProfile(db)).timezone;
  const engine = () => {
    if (!tasks) throw new Error("Background tasks aren't available here.");
    return tasks;
  };
  /** The owner's verbatim words (checked); returns the chat message they came from. */
  const verify = async (quote: string): Promise<number | null> => {
    const msgs = await ownerMessages(ctx);
    if (!quoteIsFromUser(quote, msgs.map((m) => m.content))) {
      throw quoteRefusal(ctx, "user_quote", "user_quote must be the owner's own words from a recent message, quoted verbatim. Only do this on their request; ask them if unsure.");
    }
    return quoteSources(msgs, quote).at(-1) ?? null;
  };
  const confirmSchedule = async (s: Schedule, verb: string) => {
    const zone = await tz();
    const next = nextRuns(s, 1)[0];
    return [
      `${verb} schedule ${shortId(s.id)} "${s.name}": runs ${describeTiming(s.timing, zone)} (${s.tz}).`,
      next ? `Next run: ${formatLocalShort(next, zone)}.` : "It has no upcoming run.",
      `Estimated cost: about ${usd(s.estMonthlyUsd ?? 0)} a month on the ${s.tier} model${s.reportOnlyChanges ? "; it only reports what changed" : ""}.`,
      `To pause, edit or run it now: see ${BACKGROUND_PAGE} in the dashboard. Confirm this to the owner in one short message (name, when, next run, cost).`,
    ].join("\n");
  };

  return [
    defineTool({
      name: "start_task",
      description:
        "Start a background task: Steward works on it outside this chat (tools, several steps, no one watching) and posts the result here when done. Use for substantial multi-step work, work that waits on something, or when the owner asks for it in the background. Not for quick lookups you can answer now. Its permissions in connected apps are bound to user_quote.",
      inputSchema: z.object({
        title: z.string().min(1).max(120).describe("Short title shown to the owner"),
        goal: z.string().min(1).max(4000).describe("What to achieve, with every detail the task needs (it doesn't see this chat)"),
        done_when: z.string().max(500).optional().describe("How to tell it's finished"),
        user_quote: userQuote,
      }),
      run: (i) =>
        guard(async () => {
          const sourceMessageId = await verify(i.user_quote);
          const t = await engine().launch({ title: i.title, goal: i.goal, doneWhen: i.done_when ?? null, origin: "chat", ownerQuote: i.user_quote, sourceMessageId });
          return `Started background task ${shortId(t.id)} "${t.title}" (queued). The result will be posted in this chat when it's done; progress is on the ${BACKGROUND_PAGE} page. Tell the owner in one line.`;
        }),
    }),

    defineTool({
      name: "task_status",
      description: "Background tasks: one task's status, live step, recent steps and result (by id), or without an id the open tasks and the last few finished ones.",
      inputSchema: z.object({ id: z.string().optional().describe("Task short id") }),
      run: (i) =>
        guard(async () => {
          const zone = await tz();
          if (i.id) {
            const t = await getAgentTask(db, i.id);
            const lines = [fmtAgentTask(t, zone), `Goal: ${t.goal}`];
            if (t.steps.length) lines.push(`Steps:\n${t.steps.slice(-8).map((s) => `• ${s.label} (${s.status}${s.ms !== undefined ? `, ${(s.ms / 1000).toFixed(1)} s` : ""})`).join("\n")}`);
            if (t.result) lines.push(`Result:\n${t.result.slice(0, 2000)}`);
            if (t.quiet) lines.push("Result: nothing to report (quiet run).");
            if (t.error) lines.push(`Error: ${t.error}`);
            return lines.join("\n");
          }
          const [open, finished] = await Promise.all([listAgentTasks(db, { status: "open", limit: 10 }), listAgentTasks(db, { status: "finished", limit: 5 })]);
          return [
            open.length ? `Open:\n${open.map((t) => `• ${fmtAgentTask(t, zone)}`).join("\n")}` : "No background tasks running.",
            ...(finished.length ? [`Recently finished:\n${finished.map((t) => `• ${fmtAgentTask(t, zone)}`).join("\n")}`] : []),
          ].join("\n\n");
        }),
    }),

    defineTool({
      name: "stop_task",
      description: "Stop a queued or running background task (what already ran stays done).",
      inputSchema: z.object({ id: z.string().describe("Task short id") }),
      run: (i) =>
        guard(async () => {
          const t = await engine().stop(i.id);
          return t.status === "stopped" ? `Stopped ${shortId(t.id)} "${t.title}".` : `Task ${shortId(t.id)} had already finished (${t.status}).`;
        }),
    }),

    defineTool({
      name: "create_schedule",
      description:
        "Create a schedule: Steward runs an instruction in the background at a time, once or on a repeat, and posts the result (\"every evening at 8, check my attendance and tell me what to attend\"). Offer one when the owner describes a recurring need; an instruction Steward should carry out at a time (not just a message) is a schedule, not a reminder. Its permissions in connected apps are bound to user_quote.",
      inputSchema: z.object({
        name: z.string().min(1).max(80).describe("Short name, e.g. \"Attendance check\""),
        instruction: z.string().min(1).max(4000).describe("The work for each run, self-contained (runs don't see this chat)"),
        timing: timingInput,
        tier: z.enum(["main", "fast"]).optional().describe("fast = cheaper model, fine for simple checks and summaries; main (default) for judgment and multi-step work"),
        report_only_changes: z.boolean().optional().describe("Tell the owner only what changed since the last report (quiet otherwise)"),
        user_quote: userQuote,
      }),
      run: (i) =>
        guard(async () => {
          await verify(i.user_quote);
          const s = await createSchedule(db, now(), {
            name: i.name,
            instruction: i.instruction,
            ownerQuote: i.user_quote,
            timing: toTiming(i.timing),
            tier: i.tier,
            reportOnlyChanges: i.report_only_changes,
          });
          return confirmSchedule(s, "Created");
        }),
    }),

    defineTool({
      name: "update_schedule",
      description: "Change a schedule's name, instruction, timing, model tier or report-only-changes, on the owner's words.",
      inputSchema: z.object({
        id: z.string().describe("Schedule short id"),
        name: z.string().min(1).max(80).optional(),
        instruction: z.string().min(1).max(4000).optional(),
        timing: timingInput.optional(),
        tier: z.enum(["main", "fast"]).optional(),
        report_only_changes: z.boolean().optional(),
        user_quote: userQuote,
      }),
      run: (i) =>
        guard(async () => {
          await verify(i.user_quote);
          const old = await getSchedule(db, i.id);
          // New work = new permissions: the owner's words for it are added to what the runs may rely on.
          const ownerQuote = i.instruction !== undefined ? `${old.ownerQuote}\n${i.user_quote}`.slice(-2000) : undefined;
          const s = await updateSchedule(db, now(), old.id, {
            name: i.name,
            instruction: i.instruction,
            ...(ownerQuote && { ownerQuote }),
            ...(i.timing && { timing: toTiming(i.timing) }),
            tier: i.tier,
            reportOnlyChanges: i.report_only_changes,
          });
          return confirmSchedule(s, "Updated");
        }),
    }),

    defineTool({
      name: "pause_schedule",
      description: "Pause a schedule (it stops running until resumed).",
      inputSchema: z.object({ id: z.string().describe("Schedule short id") }),
      run: (i) =>
        guard(async () => {
          const s = await pauseSchedule(db, now(), i.id);
          return `Paused ${fmtSchedule(s, await tz())}.`;
        }),
    }),

    defineTool({
      name: "resume_schedule",
      description: "Resume a paused schedule (the next run is computed from now; missed runs aren't made up).",
      inputSchema: z.object({ id: z.string().describe("Schedule short id") }),
      run: (i) =>
        guard(async () => {
          const s = await resumeSchedule(db, now(), i.id);
          return `Resumed ${fmtSchedule(s, await tz())}.`;
        }),
    }),

    defineTool({
      name: "archive_schedule",
      description: "Archive a schedule the owner no longer wants (it stops for good; kept with its history, never deleted).",
      inputSchema: z.object({ id: z.string().describe("Schedule short id"), user_quote: userQuote }),
      run: (i) =>
        guard(async () => {
          await verify(i.user_quote);
          const s = await archiveSchedule(db, now(), i.id);
          return `Archived schedule ${shortId(s.id)} "${s.name}".`;
        }),
    }),

    defineTool({
      name: "run_schedule_now",
      description: "Run a schedule now, once, as a background task (its regular runs don't move).",
      inputSchema: z.object({ id: z.string().describe("Schedule short id") }),
      run: (i) =>
        guard(async () => {
          const t = await engine().runScheduleNow(i.id);
          return `Running "${t.title}" now as task ${shortId(t.id)}; the result will be posted here.`;
        }),
    }),

    defineTool({
      name: "list_schedules",
      description: "The owner's schedules: timing, next run, model, estimated monthly cost, paused or not (with ids).",
      inputSchema: z.object({ include_archived: z.boolean().optional() }),
      run: (i) =>
        guard(async () => {
          const zone = await tz();
          const rows = await listSchedules(db, { includeArchived: i.include_archived });
          return rows.length ? rows.map((s) => `• ${fmtSchedule(s, zone)}`).join("\n") : "No schedules yet.";
        }),
    }),
  ];
}
