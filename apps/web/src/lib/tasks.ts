/**
 * Pure helpers for background tasks and schedules: human timing text, run times, costs, durations,
 * the schedule form ↔ Timing mapping and its validation, and the reducer that applies live `task`
 * SSE events to cached task lists. No React, no fetch: tested in apps/web/test/tasks.test.ts.
 */
import type { AgentSchedule, AgentTask, AgentTaskStatus, RecurrenceRule, TaskEvent, TaskStep, Timing } from "./api.ts";

// ---------- Status ----------
export type StatusTone = "neutral" | "accent" | "good" | "warn" | "bad" | "info";
export const TASK_STATUS: Record<AgentTaskStatus, { label: string; tone: StatusTone }> = {
  queued: { label: "Queued", tone: "neutral" },
  working: { label: "Working", tone: "accent" },
  waiting_approval: { label: "Needs approval", tone: "warn" },
  done: { label: "Done", tone: "good" },
  failed: { label: "Failed", tone: "bad" },
  stopped: { label: "Stopped", tone: "neutral" },
};
const OPEN: ReadonlySet<AgentTaskStatus> = new Set(["queued", "working", "waiting_approval"]);
export const isOpenStatus = (s: AgentTaskStatus) => OPEN.has(s);

// ---------- Dates in a timezone ----------
const WEEKDAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** Monday-first display order of weekday numbers (0 = Sunday). */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
export const weekdayShort = (d: number) => WEEKDAYS_SHORT[d] ?? "?";

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = tz + JSON.stringify(opts);
  let f = fmtCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: tz });
    fmtCache.set(key, f);
  }
  return f;
}
/** Local calendar fields of an instant in `tz`. */
export function zonedParts(d: Date, tz: string) {
  const parts = fmt(tz, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" }).formatToParts(d);
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "";
  const year = Number(get("year"));
  const month = Number(get("month"));
  const day = Number(get("day"));
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  return {
    year,
    month,
    day,
    hour,
    minute,
    weekday: WEEKDAYS_SHORT.indexOf(get("weekday")),
    date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Sat 4 Jan" (plus the year when it isn't `now`'s). */
function shortDay(d: Date, tz: string, now: Date): string {
  const p = zonedParts(d, tz);
  const year = p.year !== zonedParts(now, tz).year ? ` ${p.year}` : "";
  return `${WEEKDAYS_SHORT[p.weekday]} ${p.day} ${MONTHS_SHORT[p.month - 1]}${year}`;
}
const dayNumber = (date: string) => Math.round(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / 86_400_000);

/** The instant at local `date` ("YYYY-MM-DD") + `time` ("HH:MM") in `tz`, as an ISO string (UTC). */
export function zonedIso(date: string, time: string, tz: string): string {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const [h, mi] = time.split(":").map(Number) as [number, number];
  const wanted = Date.UTC(y, mo - 1, d, h, mi);
  let guess = wanted;
  // Two passes settle DST edges: offset = local-as-UTC minus the instant.
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(guess), tz);
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    guess += wanted - localAsUtc;
  }
  return new Date(guess).toISOString();
}

// ---------- Rules ----------
const DAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
/**
 * The JSON rule, or the compact string form from core/planning/recurrence.ts parsed the same way:
 * daily | weekdays | weekly:MO,TH | monthly:15 | monthly:last | monthly:2TH, optional "/N".
 * An unreadable string falls back to daily so the page still renders.
 */
export function ruleOf(rule: RecurrenceRule | string): RecurrenceRule {
  if (typeof rule !== "string") return rule;
  const [body = "", intervalPart] = rule.trim().toUpperCase().split("/");
  const n = intervalPart === undefined ? 1 : Number(intervalPart);
  const interval = Number.isInteger(n) && n >= 1 ? n : 1;
  if (body === "DAILY") return { type: "daily", interval };
  if (body === "WEEKDAYS") return { type: "weekly", interval, weekdays: [1, 2, 3, 4, 5] };
  const [kind, arg = ""] = body.split(":");
  if (kind === "WEEKLY") {
    const weekdays = [...new Set(arg.split(",").map((d) => DAY_CODES.indexOf(d.trim())).filter((d) => d >= 0))].sort((a, b) => a - b);
    if (weekdays.length) return { type: "weekly", interval, weekdays };
  }
  if (kind === "MONTHLY") {
    if (arg === "LAST") return { type: "monthly_last_day", interval };
    const nth = arg.match(/^([1-5])(SU|MO|TU|WE|TH|FR|SA)$/);
    if (nth) return { type: "monthly_weekday", interval, weekOfMonth: Number(nth[1]), weekday: DAY_CODES.indexOf(nth[2]!) };
    const day = Number(arg);
    if (Number.isInteger(day) && day >= 1 && day <= 31) return { type: "monthly", interval, monthDay: day };
  }
  return { type: "daily", interval };
}

// ---------- Timing → words ----------
const ordinal = (n: number) => {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${s}`;
};
const listJoin = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const every = (interval: number, one: string, many: string) => (interval <= 1 ? one : `Every ${interval} ${many}`);

function ruleText(rule: RecurrenceRule): string {
  switch (rule.type) {
    case "daily":
      return every(rule.interval, "Every day", "days");
    case "weekly": {
      const days = [...new Set(rule.weekdays)].sort((a, b) => WEEK_ORDER.indexOf(a) - WEEK_ORDER.indexOf(b));
      const key = days.join(",");
      if (rule.interval <= 1) {
        if (days.length === 7) return "Every day";
        if (key === "1,2,3,4,5") return "Every weekday";
        if (key === "6,0") return "Every weekend";
        if (days.length === 1) return `Every ${WEEKDAYS_LONG[days[0]!]}`;
        return `Every ${listJoin(days.map(weekdayShort))}`;
      }
      const named = days.length === 1 ? WEEKDAYS_LONG[days[0]!]! : key === "1,2,3,4,5" ? "weekdays" : listJoin(days.map(weekdayShort));
      return `Every ${rule.interval} weeks on ${named}`;
    }
    case "monthly":
      return `${every(rule.interval, "Monthly", "months")} on the ${ordinal(rule.monthDay)}`;
    case "monthly_last_day":
      return `${every(rule.interval, "Monthly", "months")} on the last day`;
    case "monthly_weekday":
      return `${every(rule.interval, "Monthly", "months")} on the ${rule.weekOfMonth === 5 ? "last" : ordinal(rule.weekOfMonth)} ${WEEKDAYS_LONG[rule.weekday]}`;
  }
}

/** "Every weekday at 20:00", "Every Mon, Wed and Fri at 09:00", "Once on Sat 4 Jan, 09:00". */
export function timingText(t: Timing, tz: string, now: Date = new Date()): string {
  if (t.kind === "once") {
    const d = new Date(t.at);
    return `Once on ${shortDay(d, tz, now)}, ${zonedParts(d, tz).time}`;
  }
  return `${ruleText(ruleOf(t.rule))} at ${t.time}`;
}

/** "Today, 20:00" · "Tomorrow, 08:00" · "Mon 6 Jan, 09:00". */
export function runTimeText(iso: string, tz: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const p = zonedParts(d, tz);
  const diff = dayNumber(p.date) - dayNumber(zonedParts(now, tz).date);
  const day = diff === 0 ? "Today" : diff === 1 ? "Tomorrow" : diff === -1 ? "Yesterday" : shortDay(d, tz, now);
  return `${day}, ${p.time}`;
}

/** The next runs for the tooltip (at most 3). */
export const nextRunsText = (runs: string[], tz: string, now: Date = new Date()) => runs.slice(0, 3).map((r) => runTimeText(r, tz, now));

/** Roughly how many runs a month a timing makes (for the form's cost hint). */
export function runsPerMonth(t: Timing): number {
  if (t.kind === "once") return 1;
  const r = ruleOf(t.rule);
  const per = r.type === "daily" ? 30.4 : r.type === "weekly" ? new Set(r.weekdays).size * 4.35 : 1;
  return per / Math.max(1, r.interval);
}

// ---------- Money and time ----------
/** "~$0.42/mo"; null when the server has no estimate yet. */
export function monthlyCostText(usd: number | null): string | null {
  if (usd === null || !Number.isFinite(usd)) return null;
  if (usd === 0) return "$0/mo";
  if (usd < 0.01) return "<$0.01/mo";
  return `~$${usd >= 10 ? Math.round(usd) : usd.toFixed(2)}/mo`;
}
/** Cost of one run: "$0.03", "<$0.01", "$0.00". */
export function costText(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  return usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`;
}
/** "850 ms", "4.2 s", "12 s", "3 min 4 s", "1 h 5 min". */
export function durationText(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1).replace(/\.0$/, "")} s`;
  if (s < 60) return `${Math.round(s)} s`;
  const totalS = Math.round(s);
  const h = Math.floor(totalS / 3600);
  const m = Math.floor((totalS % 3600) / 60);
  const rest = totalS % 60;
  if (h > 0) return m ? `${h} h ${m} min` : `${h} h`;
  return rest ? `${m} min ${rest} s` : `${m} min`;
}
export function taskDurationMs(t: Pick<AgentTask, "startedAt" | "finishedAt">): number | null {
  if (!t.startedAt || !t.finishedAt) return null;
  return Math.max(0, new Date(t.finishedAt).getTime() - new Date(t.startedAt).getTime());
}

// ---------- Live events ----------
export const MAX_STEPS = 50;

/** A step event: a finished step replaces the running step with the same label; anything else is appended. */
export function upsertStep(steps: TaskStep[], step: TaskStep, cap = MAX_STEPS): TaskStep[] {
  let idx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]!.label === step.label && steps[i]!.status === "running") {
      idx = i;
      break;
    }
  }
  const next = idx >= 0 ? steps.map((s, i) => (i === idx ? step : s)) : [...steps, step];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/** Apply one event to a task it belongs to. */
export function applyTaskEvent(task: AgentTask, ev: TaskEvent): AgentTask {
  if (ev.task) return ev.task;
  switch (ev.kind) {
    case "step":
      return ev.step ? { ...task, steps: upsertStep(task.steps, ev.step) } : task;
    case "now":
      return { ...task, nowLine: ev.text ?? null };
    case "result":
      return { ...task, result: ev.text ?? task.result };
    default:
      return task;
  }
}

/**
 * Apply an event to a cached list. `scope` says which tasks the list holds: open ones, finished
 * ones, or the runs of one schedule. Returns null when the event names a task the open list doesn't
 * have and carries no task snapshot, so the caller should refetch.
 */
export function reduceTaskList(list: AgentTask[], ev: TaskEvent, scope: "open" | "finished" | { scheduleId: string }): AgentTask[] | null {
  const idx = list.findIndex((t) => t.id === ev.taskId);
  if (ev.task) {
    const belongs = scope === "open" ? isOpenStatus(ev.task.status) : scope === "finished" ? !isOpenStatus(ev.task.status) : ev.task.scheduleId === scope.scheduleId;
    if (!belongs) return idx >= 0 ? list.filter((_, i) => i !== idx) : list;
    return idx >= 0 ? list.map((t, i) => (i === idx ? ev.task! : t)) : [ev.task, ...list];
  }
  if (idx < 0) return scope === "open" ? null : list;
  return list.map((t, i) => (i === idx ? applyTaskEvent(t, ev) : t));
}

/** Tolerant parse of an SSE payload; null when it isn't a task event. */
export function parseTaskEvent(data: string): TaskEvent | null {
  try {
    const v = JSON.parse(data) as Partial<TaskEvent>;
    if (typeof v?.taskId !== "string" || !["status", "step", "now", "result"].includes(v.kind as string)) return null;
    return v as TaskEvent;
  } catch {
    return null;
  }
}

// ---------- Chat line ----------
/** The task the chat line should name: one that needs approval first, then working, then queued. */
export function leadTask(open: AgentTask[]): AgentTask | null {
  return open.find((t) => t.status === "waiting_approval") ?? open.find((t) => t.status === "working") ?? open[0] ?? null;
}
/** "2 tasks running · Checking Hajiri attendance" (· "1 needs approval"). */
export function tasksLineText(open: AgentTask[]): string | null {
  const lead = leadTask(open);
  if (!lead) return null;
  const n = open.length;
  const waiting = open.filter((t) => t.status === "waiting_approval").length;
  const head = `${n} ${n === 1 ? "task" : "tasks"} running`;
  const what = lead.status === "waiting_approval" ? `${lead.title} needs approval` : (lead.nowLine ?? lead.title);
  const more = waiting > (lead.status === "waiting_approval" ? 1 : 0) ? ` · ${waiting} need${waiting === 1 ? "s" : ""} approval` : "";
  return `${head} · ${what}${more}`;
}

// ---------- Schedule form ----------
export type Repeat = "daily" | "weekdays" | "weekly" | "monthly";
export interface ScheduleForm {
  name: string;
  instruction: string;
  kind: "once" | "recurring";
  /** Once: local date "YYYY-MM-DD". */
  date: string;
  /** Local "HH:MM" (both kinds). */
  time: string;
  repeat: Repeat;
  weekdays: number[];
  monthDay: number | "last";
  tier: "main" | "fast";
  reportOnlyChanges: boolean;
}
export type FormErrors = Partial<Record<"name" | "instruction" | "date" | "time" | "weekdays" | "monthDay", string>>;

export function emptyScheduleForm(tz: string, now: Date = new Date()): ScheduleForm {
  const tomorrow = zonedParts(new Date(now.getTime() + 86_400_000), tz).date;
  return { name: "", instruction: "", kind: "recurring", date: tomorrow, time: "09:00", repeat: "weekdays", weekdays: [1], monthDay: 1, tier: "fast", reportOnlyChanges: false };
}

export function timingFromForm(f: ScheduleForm, tz: string): Timing {
  if (f.kind === "once") return { kind: "once", at: zonedIso(f.date, f.time, tz) };
  const rule: RecurrenceRule =
    f.repeat === "daily"
      ? { type: "daily", interval: 1 }
      : f.repeat === "weekdays"
        ? { type: "weekly", interval: 1, weekdays: [1, 2, 3, 4, 5] }
        : f.repeat === "weekly"
          ? { type: "weekly", interval: 1, weekdays: [...new Set(f.weekdays)].sort((a, b) => a - b) }
          : f.monthDay === "last"
            ? { type: "monthly_last_day", interval: 1 }
            : { type: "monthly", interval: 1, monthDay: f.monthDay };
  return { kind: "recurring", rule, time: f.time };
}

/** Prefill the form from a saved schedule. Rules the builder can't express keep their closest shape. */
export function formFromSchedule(s: Pick<AgentSchedule, "name" | "instruction" | "timing" | "tz" | "tier" | "reportOnlyChanges">, now: Date = new Date()): ScheduleForm {
  const base = { ...emptyScheduleForm(s.tz, now), name: s.name, instruction: s.instruction, tier: s.tier, reportOnlyChanges: s.reportOnlyChanges };
  const t = s.timing;
  if (t.kind === "once") {
    const p = zonedParts(new Date(t.at), s.tz);
    return { ...base, kind: "once", date: p.date, time: p.time };
  }
  const r = ruleOf(t.rule);
  const rec = { ...base, kind: "recurring" as const, time: t.time };
  if (r.type === "daily") return { ...rec, repeat: "daily" };
  if (r.type === "weekly") {
    const key = [...new Set(r.weekdays)].sort().join(",");
    if (key === "1,2,3,4,5") return { ...rec, repeat: "weekdays" };
    if (key === "0,1,2,3,4,5,6") return { ...rec, repeat: "daily" };
    return { ...rec, repeat: "weekly", weekdays: r.weekdays };
  }
  if (r.type === "monthly") return { ...rec, repeat: "monthly", monthDay: r.monthDay };
  return { ...rec, repeat: "monthly", monthDay: "last" };
}

/** True when saving this form would lose part of the rule (intervals, nth weekday of the month). */
export function builderCanExpress(t: Timing): boolean {
  if (t.kind === "once") return true;
  const r = ruleOf(t.rule);
  return r.interval <= 1 && r.type !== "monthly_weekday";
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function validateScheduleForm(f: ScheduleForm, tz: string, now: Date = new Date()): FormErrors {
  const e: FormErrors = {};
  const name = f.name.trim();
  if (!name) e.name = "Give it a short name, like “Attendance check”.";
  else if (name.length > 80) e.name = "Keep the name under 80 characters.";
  const ins = f.instruction.trim();
  if (!ins) e.instruction = "Say what Steward should do each time it runs.";
  else if (ins.length < 10) e.instruction = "Add a bit more detail so Steward knows what to do.";
  else if (ins.length > 4000) e.instruction = "Keep the instruction under 4,000 characters.";
  if (!TIME_RE.test(f.time)) e.time = "Pick a time.";
  if (f.kind === "once") {
    if (!DATE_RE.test(f.date)) e.date = "Pick a date.";
    else if (!e.time && new Date(zonedIso(f.date, f.time, tz)).getTime() <= now.getTime()) e.date = "That time has already passed. Pick a time in the future.";
  } else if (f.repeat === "weekly" && f.weekdays.length === 0) {
    e.weekdays = "Pick at least one day.";
  } else if (f.repeat === "monthly" && f.monthDay !== "last" && !(Number.isInteger(f.monthDay) && f.monthDay >= 1 && f.monthDay <= 31)) {
    e.monthDay = "Pick a day between 1 and 31.";
  }
  return e;
}

// ---------- Ideas ----------
export const SCHEDULE_IDEAS = [
  "Every weekday at 8:00, summarise my day and anything urgent",
  "Every evening at 20:00, check my attendance in Hajiri and tell me which classes I must attend tomorrow",
  "Every Monday at 9:00, review last week's goals",
];
