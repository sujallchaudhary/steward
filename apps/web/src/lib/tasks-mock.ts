/**
 * DEV-ONLY fixtures for background tasks and schedules (the contract's /api/tasks and /api/schedules
 * routes) so the Tasks & schedules page and the chat tasks line can be built and screenshotted
 * before the server routes exist. Loaded only when the dashboard is built with VITE_MOCK_TASKS=1
 * (vite.config.ts defines __MOCK_TASKS__; a normal build drops the import in lib/api.ts and this
 * file never ships). State lives in memory and resets on reload. Live `task` events are published
 * through lib/task-live.ts, exactly where the real SSE events land.
 *
 * Scenarios: a working task whose steps advance every ~2.5 s (it finishes, then a new run starts);
 * one waiting for approval and one queued (both started from chat, matched to your latest chat
 * message so the "Task started" chip shows); a task that failed two hours ago; finished runs (done,
 * quiet, stopped, failed); four schedules: weekdays (morning brief), daily with "only report changes"
 * and a baseline (attendance), weekly paused after 3 failures (goals review; its rule in the string
 * form "weekly:MO"), once (passport).
 *
 * localStorage.mockTasks = "empty" starts with nothing (empty states).
 *
 * To remove: delete this file, the __MOCK_TASKS__ branch in lib/api.ts, its line in src/env.d.ts
 * and the `define` entry in vite.config.ts.
 */
import { ApiError, type AgentSchedule, type AgentTask, type NewScheduleInput, type ScheduleListItem, type TaskStep, type Timing } from "./api.ts";
import { emitTaskEvent } from "./task-live.ts";
import { ruleOf, runsPerMonth, zonedIso, zonedParts } from "./tasks.ts";

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const ago = (ms: number) => iso(Date.now() - ms);
let seq = 100;
const newId = (p: string) => `${p}-${(seq++).toString(36)}`;

// ---------- Next runs (enough of recurrence.ts for the fixtures) ----------
function nextRuns(t: Timing, tz: string, after: number, count = 3): string[] {
  if (t.kind === "once") return new Date(t.at).getTime() > after ? [t.at] : [];
  const out: string[] = [];
  const r = ruleOf(t.rule);
  for (let k = 0; k < 400 && out.length < count; k++) {
    const p = zonedParts(new Date(after + k * DAY), tz);
    const lastDay = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
    const match =
      r.type === "daily"
        ? true
        : r.type === "weekly"
          ? r.weekdays.includes(p.weekday)
          : r.type === "monthly"
            ? p.day === Math.min(r.monthDay, lastDay)
            : r.type === "monthly_last_day"
              ? p.day === lastDay
              : p.weekday === r.weekday && Math.ceil(p.day / 7) === r.weekOfMonth;
    if (!match) continue;
    const at = zonedIso(p.date, t.time, tz);
    if (new Date(at).getTime() > after) out.push(at);
  }
  return out;
}

// ---------- Fixtures ----------
const step = (label: string, status: TaskStep["status"], ms: number | undefined, at: number): TaskStep => ({ label, status, ...(ms !== undefined && { ms }), at: iso(at) });

function task(o: Partial<AgentTask> & Pick<AgentTask, "id" | "title" | "status">): AgentTask {
  const created = o.createdAt ?? ago(10 * MIN);
  return {
    goal: o.title,
    doneWhen: null,
    origin: "chat",
    scheduleId: null,
    ownerQuote: o.title,
    sourceMessageId: null,
    nowLine: null,
    steps: [],
    result: null,
    quiet: false,
    error: null,
    costUsd: 0,
    startedAt: created,
    finishedAt: null,
    createdAt: created,
    updatedAt: created,
    ...o,
  };
}

function schedule(o: Partial<AgentSchedule> & Pick<AgentSchedule, "id" | "name" | "instruction" | "timing">): AgentSchedule {
  return {
    ownerQuote: o.instruction,
    tz: TZ,
    nextRunAt: null,
    active: true,
    tier: "fast",
    reportOnlyChanges: false,
    baseline: null,
    consecutiveFailures: 0,
    pausedReason: null,
    lastRunAt: null,
    lastTaskId: null,
    estMonthlyUsd: null,
    createdAt: ago(20 * DAY),
    updatedAt: ago(2 * DAY),
    archivedAt: null,
    ...o,
  };
}

const HAJIRI_STEPS = [
  "Opened Hajiri",
  "Signed in with your saved login",
  "Read attendance for 6 subjects",
  "Checked tomorrow's timetable",
  "Worked out the 75% rule per subject",
  "Compared with the last report",
  "Wrote the summary",
];
const HAJIRI_NOW = ["Opening Hajiri", "Signing in", "Checking Hajiri attendance", "Reading tomorrow's timetable", "Working out which classes you can miss", "Comparing with yesterday", "Writing it up"];
const HAJIRI_RESULT =
  "Tomorrow you must attend Operating Systems (9:00) and DBMS lab (14:00): both are at 74%. Maths is at 81%, so you can skip one class this week. Nothing else changed since yesterday.";
const BASELINE =
  "Attendance: OS 74% (must attend), DBMS 74% (must attend), Maths 81%, CN 86%, SE 90%, Economics 78%. Tomorrow: OS 9:00, Maths 11:00, DBMS lab 14:00.";

let tasks: AgentTask[] = [];
let schedules: AgentSchedule[] = [];
let seeded = false;

function pastRuns(scheduleId: string, title: string, every: number, count: number, pick: (i: number) => Partial<AgentTask>): AgentTask[] {
  return Array.from({ length: count }, (_, i) => {
    const start = Date.now() - (i + 1) * every - 7 * MIN;
    const dur = 40_000 + ((i * 7919) % 50_000);
    return task({
      id: `${scheduleId}-run-${i}`,
      title,
      status: "done",
      origin: "schedule",
      scheduleId,
      createdAt: iso(start),
      startedAt: iso(start),
      finishedAt: iso(start + dur),
      updatedAt: iso(start + dur),
      costUsd: 0.004 + ((i * 37) % 9) / 1000,
      steps: [step("Read your calendar", "ok", 900, start + 2000), step("Checked urgent mail", "ok", 2100, start + 5000), step("Wrote the summary", "ok", 1400, start + dur - 1000)],
      ...pick(i),
    });
  });
}

function seed() {
  seeded = true;
  if (typeof localStorage !== "undefined" && localStorage.getItem("mockTasks") === "empty") return;
  const nextSat = (() => {
    for (let k = 1; k <= 7; k++) {
      const p = zonedParts(new Date(Date.now() + k * DAY), TZ);
      if (p.weekday === 6) return zonedIso(p.date, "09:00", TZ);
    }
    return iso(Date.now() + 3 * DAY);
  })();
  schedules = [
    schedule({
      id: "s-brief",
      name: "Morning brief",
      instruction: "Every weekday at 8:00, summarise my calendar for the day, anything urgent in my inbox and the one thing I should do first.",
      ownerQuote: "every weekday at 8 give me a quick summary of my day and anything urgent",
      timing: { kind: "recurring", rule: { type: "weekly", interval: 1, weekdays: [1, 2, 3, 4, 5] }, time: "08:00" },
      estMonthlyUsd: 0.38,
      lastRunAt: ago(1 * DAY + 2 * HOUR),
    }),
    schedule({
      id: "s-hajiri",
      name: "Attendance check",
      instruction:
        "Every evening at 20:00, open Hajiri, read my attendance per subject and tomorrow's timetable, and tell me which classes I must attend to stay above 75%. Only tell me when something changed.",
      ownerQuote: "every evening at 8 check my attendance in hajiri and tell me which classes I must attend tomorrow, only if something changed",
      timing: { kind: "recurring", rule: { type: "daily", interval: 1 }, time: "20:00" },
      tier: "main",
      reportOnlyChanges: true,
      baseline: BASELINE,
      estMonthlyUsd: 1.92,
      lastRunAt: ago(20 * HOUR),
    }),
    schedule({
      id: "s-goals",
      name: "Weekly goals review",
      instruction: "Every Monday at 9:00, review last week's goals: what moved, what stalled and one suggestion for this week.",
      ownerQuote: "every monday at 9 review last week's goals with me",
      timing: { kind: "recurring", rule: "weekly:MO", time: "09:00" }, // the server may send the string form
      tier: "main",
      active: false,
      consecutiveFailures: 3,
      pausedReason: "Paused after 3 failed runs in a row: Google Calendar needs reconnecting.",
      estMonthlyUsd: 0.27,
      lastRunAt: ago(5 * DAY),
    }),
    schedule({
      id: "s-passport",
      name: "Passport renewal",
      instruction: "Check the passport appointment site for open slots in Pune next week and tell me the earliest three.",
      timing: { kind: "once", at: nextSat },
      estMonthlyUsd: 0.02,
      createdAt: ago(1 * DAY),
    }),
  ];

  const hajiriRuns = pastRuns("s-hajiri", "Attendance check", DAY, 8, (i) =>
    i === 2
      ? { status: "failed", error: "Hajiri didn't load in time (timed out after 60 s).", result: null, costUsd: 0.011 }
      : i === 0 || i === 4
        ? { result: i === 0 ? `${BASELINE}\n\nChanged: DBMS dropped from 76% to 74%, so the lab is now a must.` : BASELINE, costUsd: 0.034 }
        : { result: null, quiet: true, costUsd: 0.021 },
  );
  const briefRuns = pastRuns("s-brief", "Morning brief", DAY, 6, (i) => ({
    result:
      i === 0
        ? "3 meetings today (first at 10:30 with Priya). Urgent: the scholarship form closes at 17:00. Start with the DBMS assignment before 10:30."
        : "2 meetings today. Nothing urgent in your inbox. Start with the OS revision.",
  }));
  const goalsRuns = pastRuns("s-goals", "Weekly goals review", 7 * DAY, 4, (i) =>
    i < 3 ? { status: "failed", error: "Google Calendar needs reconnecting (token revoked).", costUsd: 0.003 } : { result: "Fitness moved (4 of 4 runs); the side project stalled. Suggestion: block Tuesday evening for it." },
  );

  const now = Date.now();
  tasks = [
    task({
      id: "t-flights",
      title: "Compare flights to Goa for the long weekend",
      goal: "Find the three best return flights Pune → Goa for 24–27 Jan under ₹9,000, then hold the best one.",
      doneWhen: "A fare is held, or you've picked one",
      status: "waiting_approval",
      ownerQuote: "find me flights to goa for the long weekend and hold the best one",
      nowLine: "Waiting for you to approve holding the IndiGo 6E-512 fare (₹7,840)",
      startedAt: ago(14 * MIN),
      createdAt: ago(14 * MIN),
      costUsd: 0.071,
      steps: [
        step("Searched the web for Pune → Goa fares", "ok", 3200, now - 13 * MIN),
        step("Read 4 airline pages", "ok", 18_400, now - 12 * MIN),
        step("Compared 11 fares", "ok", 1100, now - 11 * MIN),
        step("Asked to hold IndiGo 6E-512", "running", undefined, now - 10 * MIN),
      ],
    }),
    task({
      id: "t-review",
      title: "Draft the weekly review notes",
      status: "queued",
      ownerQuote: "and draft my weekly review notes too",
      nowLine: "Starts when a slot frees up",
      startedAt: null,
      createdAt: ago(3 * MIN),
    }),
    task({
      id: "t-newsletters",
      title: "Summarise unread newsletters",
      status: "failed",
      error: "Gmail isn't connected. Connect Google in Connectors and try again.",
      startedAt: ago(2 * HOUR + 3 * MIN),
      finishedAt: ago(2 * HOUR),
      createdAt: ago(2 * HOUR + 3 * MIN),
      costUsd: 0.004,
      steps: [step("Looked for your newsletters", "error", 800, now - 2 * HOUR)],
    }),
    task({
      id: "t-laptop",
      title: "Research a laptop under ₹80k for coding",
      status: "done",
      result: "Best fit: Lenovo Yoga Slim 7 (Ryzen 7, 16 GB, ₹74,990). Runner-up: ASUS Zenbook 14 OLED (₹78,500). Both have 10 h+ battery; the Yoga has the better keyboard.",
      startedAt: ago(26 * HOUR),
      finishedAt: ago(26 * HOUR - 4 * MIN - 12_000),
      createdAt: ago(26 * HOUR),
      costUsd: 0.182,
      steps: [step("Searched the web", "ok", 2800, now - 26 * HOUR), step("Read 7 reviews", "ok", 41_000, now - 26 * HOUR), step("Compared specs and prices", "ok", 1900, now - 26 * HOUR)],
    }),
    task({
      id: "t-hostel",
      title: "Find the hostel fee deadline",
      status: "stopped",
      error: "You stopped it.",
      startedAt: ago(3 * DAY),
      finishedAt: ago(3 * DAY - 40_000),
      createdAt: ago(3 * DAY),
      costUsd: 0.009,
    }),
    ...hajiriRuns,
    ...briefRuns,
    ...goalsRuns,
  ];
  startHajiriRun();
  void attachChatMessages();
}

/** Match the chat-started tasks to your latest chat messages so the "Task started" chip shows. */
async function attachChatMessages() {
  try {
    const res = await fetch("/api/messages?limit=50", { credentials: "same-origin" });
    if (!res.ok) return;
    const msgs = (await res.json()) as Array<{ id: number; role: string }>;
    const users = msgs.filter((m) => m.role === "user").map((m) => m.id);
    const ids = ["t-flights", "t-review", "t-laptop"];
    ids.forEach((id, i) => {
      const t = tasks.find((x) => x.id === id);
      const mid = users[users.length - 1 - Math.min(i, users.length - 1)];
      if (t && mid !== undefined) {
        t.sourceMessageId = i === 1 ? users[users.length - 1]! : mid;
        emitTaskEvent({ taskId: t.id, kind: "status", task: { ...t } });
      }
    });
  } catch {
    // no chat yet: no chips
  }
}

// ---------- The live run ----------
let timer: ReturnType<typeof setTimeout> | undefined;

function startRun(scheduleId: string | null, title: string): AgentTask {
  const t = task({
    id: newId("t"),
    title,
    status: "working",
    origin: scheduleId ? "schedule" : "manual",
    scheduleId,
    nowLine: HAJIRI_NOW[0]!,
    startedAt: iso(Date.now()),
    createdAt: iso(Date.now()),
    steps: [step(HAJIRI_STEPS[0]!, "running", undefined, Date.now())],
  });
  tasks.unshift(t);
  emitTaskEvent({ taskId: t.id, kind: "status", task: { ...t } });
  return t;
}

function advance(id: string, i: number) {
  const t = tasks.find((x) => x.id === id);
  if (!t || t.status !== "working") return;
  const now = Date.now();
  const done = step(HAJIRI_STEPS[i]!, "ok", 1800 + ((i * 977) % 3000), now);
  t.steps = t.steps.map((s) => (s.label === done.label && s.status === "running" ? done : s));
  t.costUsd += 0.004;
  emitTaskEvent({ taskId: id, kind: "step", step: done });
  if (i + 1 < HAJIRI_STEPS.length) {
    const next = step(HAJIRI_STEPS[i + 1]!, "running", undefined, now);
    t.steps = [...t.steps, next];
    t.nowLine = HAJIRI_NOW[i + 1]!;
    emitTaskEvent({ taskId: id, kind: "step", step: next });
    emitTaskEvent({ taskId: id, kind: "now", text: t.nowLine });
    timer = setTimeout(() => advance(id, i + 1), 2500);
    return;
  }
  Object.assign(t, { status: "done", result: HAJIRI_RESULT, nowLine: null, finishedAt: iso(now), updatedAt: iso(now) });
  emitTaskEvent({ taskId: id, kind: "result", text: HAJIRI_RESULT });
  emitTaskEvent({ taskId: id, kind: "status", task: { ...t } });
  const s = schedules.find((x) => x.id === t.scheduleId);
  if (s) Object.assign(s, { lastRunAt: iso(now), lastTaskId: t.id, baseline: HAJIRI_RESULT });
  timer = setTimeout(startHajiriRun, 6000); // keep something live on screen
}

function startHajiriRun() {
  clearTimeout(timer);
  const t = startRun("s-hajiri", "Attendance check");
  timer = setTimeout(() => advance(t.id, 0), 2500);
}

// ---------- Routes ----------
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const OPEN = new Set(["queued", "working", "waiting_approval"]);
const withNext = (s: AgentSchedule): ScheduleListItem => {
  const runs = s.active ? nextRuns(s.timing, s.tz, Date.now()) : [];
  return { ...s, nextRunAt: runs[0] ?? null, nextRuns: runs };
};
const estimate = (timing: Timing, tier: "main" | "fast") => Math.round(runsPerMonth(timing) * (tier === "main" ? 0.045 : 0.012) * 100) / 100;

function validate(b: Partial<NewScheduleInput>, partial: boolean) {
  if (!partial || b.name !== undefined) if (!b.name?.trim()) throw new ApiError(400, "name is required");
  if (!partial || b.instruction !== undefined) if (!b.instruction?.trim()) throw new ApiError(400, "instruction is required");
  if (!partial || b.timing !== undefined) {
    if (!b.timing) throw new ApiError(400, "timing is required");
    if (b.timing.kind === "once" && new Date(b.timing.at).getTime() <= Date.now()) throw new ApiError(400, "That time has already passed.");
  }
}

export async function mockTasksRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (!seeded) seed();
  await delay(120);
  const url = new URL(path, "http://x");
  const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "api"
  const out = (v: unknown) => clone(v) as T;

  if (parts[0] === "tasks") {
    if (method === "GET" && parts.length === 1) {
      const status = url.searchParams.get("status");
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const list = status === "open" ? tasks.filter((t) => OPEN.has(t.status)) : tasks.filter((t) => !OPEN.has(t.status)).sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""));
      return out({ tasks: list.slice(0, limit) });
    }
    const t = tasks.find((x) => x.id === parts[1]);
    if (!t) throw new ApiError(404, "Task not found");
    if (method === "GET" && parts.length === 2) return out(t);
    if (method === "POST" && parts[2] === "stop") {
      if (OPEN.has(t.status)) {
        Object.assign(t, { status: "stopped", error: "You stopped it.", nowLine: null, finishedAt: iso(Date.now()), updatedAt: iso(Date.now()) });
        t.steps = t.steps.map((s) => (s.status === "running" ? { ...s, status: "error" as const } : s));
        emitTaskEvent({ taskId: t.id, kind: "status", task: clone(t) });
        if (t.scheduleId === "s-hajiri") timer = setTimeout(startHajiriRun, 8000);
      }
      return out(t);
    }
  }

  if (parts[0] === "schedules") {
    if (method === "GET" && parts.length === 1) return out({ schedules: schedules.filter((s) => !s.archivedAt).map(withNext) });
    if (method === "POST" && parts.length === 1) {
      const b = body as NewScheduleInput;
      validate(b, false);
      const tier = b.tier ?? "fast";
      const s = schedule({
        id: newId("s"),
        name: b.name.trim(),
        instruction: b.instruction.trim(),
        ownerQuote: `Created in the dashboard: ${b.instruction.trim()}`,
        timing: b.timing,
        tier,
        reportOnlyChanges: Boolean(b.reportOnlyChanges),
        estMonthlyUsd: estimate(b.timing, tier),
        createdAt: iso(Date.now()),
        updatedAt: iso(Date.now()),
      });
      schedules.push(s);
      return out(withNext(s));
    }
    const s = schedules.find((x) => x.id === parts[1] && !x.archivedAt);
    if (!s) throw new ApiError(404, "Schedule not found");
    if (method === "GET" && parts.length === 2) {
      const runs = tasks.filter((t) => t.scheduleId === s.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20);
      return out({ ...withNext(s), runs });
    }
    if (method === "PATCH") {
      const b = body as Partial<NewScheduleInput> & { active?: boolean };
      validate(b, true);
      Object.assign(s, b, { updatedAt: iso(Date.now()) });
      if (b.active === true) Object.assign(s, { pausedReason: null, consecutiveFailures: 0 });
      if (b.timing || b.tier) s.estMonthlyUsd = estimate(s.timing, s.tier);
      return out(withNext(s));
    }
    if (method === "POST" && parts[2] === "run") {
      const running = tasks.find((t) => t.scheduleId === s.id && OPEN.has(t.status));
      if (running) throw new ApiError(409, "A run of this schedule is already going.");
      if (s.id === "s-hajiri") {
        clearTimeout(timer);
        const t = startRun(s.id, s.name);
        timer = setTimeout(() => advance(t.id, 0), 2500);
        return out(t);
      }
      const t = startRun(s.id, s.name);
      t.nowLine = "Starting";
      setTimeout(() => {
        Object.assign(t, { status: "done", result: "Done: nothing new since the last run.", quiet: false, nowLine: null, finishedAt: iso(Date.now()), costUsd: 0.006 });
        t.steps = [step("Ran the instruction", "ok", 3900, Date.now())];
        emitTaskEvent({ taskId: t.id, kind: "status", task: clone(t) });
      }, 4000);
      return out(t);
    }
    if (method === "POST" && parts[2] === "archive") {
      s.archivedAt = iso(Date.now());
      return out({ ok: true });
    }
  }
  throw new ApiError(404, `Mock: no route for ${method} ${path}`);
}
