/**
 * Dashboard preview: in-memory Postgres (PGlite), demo data, no Docker or Telegram.
 *
 *   npm run web:build && npm run preview
 *
 * LIVE mode (ANTHROPIC_API_KEY set, or `ant auth login` + PREVIEW_LIVE=1): the real agent, rituals,
 * weekly review, recommendations, and the proactive observer ticking every minute: on demo data,
 * with a $1/day budget. SCRIPTED mode (no key): live demo events play out so the dashboard moves.
 * Proactive messages that would go to Telegram show up in the dashboard conversation instead.
 */
import { serve } from "@hono/node-server";
import { type Notifier, type TurnProgress, classifyUnknown, createClaudeClient, createDecider, observerTick, providerOf, recommendNext, respond, stepLabel } from "@steward/brain";
import {
  addLearningItem,
  appendMessage,
  recordTrace,
  authenticateDevice,
  createDevice,
  createGoal,
  createNote,
  createTask,
  createPerson,
  touchPerson,
  createTrack,
  ingestBlocks,
  localDate,
  localToDate,
  logToolCall,
  matters,
  proposeInsight,
  recordDeviceEvent,
  recordUsage,
  respondInsight,
  savePlan,
  saveWeeklyPlan,
  setMode,
  setPrepared,
  shortId,
  updateDeviceHealth,
  updateLearningItem,
  updateProfile,
  updateTask,
  updateTrack,
  upsertCalendarEvents,
  upsertMatter,
  weekStartOf,
  nextWeekStart,
  remember,
  attachSchedule,
  buildDayContext,
  buildSchedule,
} from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { TZDate } from "@date-fns/tz";
import { eq, sql } from "drizzle-orm";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { captureLink } from "../apps/server/src/capture.ts";
import type { Env } from "../apps/server/src/env.ts";
import { EventBus, recordingNotifier } from "../apps/server/src/events.ts";
import { createHttpApp, createLoginLink } from "../apps/server/src/http.ts";
import { IntegrationStore } from "../apps/server/src/integrations/store.ts";
import { STATUS_FILE, UpdateChecker } from "../apps/server/src/updates.ts";
import { RuntimeConfig } from "../apps/server/src/config.ts";
import { ModelsManager } from "../apps/server/src/model-connections.ts";
import { type JobDeps, runDigest, runRitual, runWeeklyReview } from "../apps/server/src/jobs.ts";

const PORT = Number(process.env.PORT ?? 8787);
const PUBLIC_URL = `http://localhost:${PORT}`;
const TZ = process.env.PREVIEW_TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
const SECRET = "preview-secret-preview-secret-0000";
const BEDROCK = process.env.STEWARD_PROVIDER === "bedrock";
const LIVE = Boolean(process.env.ANTHROPIC_API_KEY) || BEDROCK || process.env.PREVIEW_LIVE === "1";
const BUDGET = Number(process.env.PREVIEW_BUDGET_USD ?? 1);
const log = pino({ level: "warn" });

// ---------- A moving clock (shifted to the afternoon if you run this early in the day) ----------
const real = new Date();
const realHour = new TZDate(real, TZ).getHours();
const shiftMs = realHour < 10 ? localToDate(localDate(real, TZ), "16:30", TZ).getTime() - real.getTime() : 0;
const now = () => new Date(Date.now() + shiftMs);
const START = now();
const DAY = localDate(START, TZ);
const at = (hhmm: string, dayOffset = 0) => localToDate(localDate(new Date(START.getTime() + dayOffset * 86_400_000), TZ), hhmm, TZ);
const past = (d: Date) => d.getTime() <= START.getTime();

const { db } = await createTestDb();
const bus = new EventBus();
const silent: Notifier = { send: async () => undefined };
const notifier = recordingNotifier(silent, db, bus); // "Telegram" = the dashboard conversation
const store = new IntegrationStore(db, SECRET);

// ---------- Seed: a lived-in week ----------
await updateProfile(db, {
  timezone: TZ,
  onboardedAt: new Date(START.getTime() - 10 * 86_400_000),
  manualMd: "- Works best on deep work before lunch.\n- Gets derailed by YouTube after 9pm.\n- Wants blunt, short feedback.",
  settings: { wakeTime: "07:00", sleepTime: "23:30", weekStartsOn: 1 },
});

const rust = await createGoal(db, { title: "Learn Rust", why: "Build faster tools at work", area: "learning", horizon: "quarter", weeklyTargetMin: 240 });
const fit = await createGoal(db, { title: "Run a 10k", why: "Energy and headspace", area: "health", weeklyTargetMin: 150 });
await createGoal(db, { title: "Ship Steward v1", why: "Use it daily", area: "career", horizon: "week" });

const proposal = await createTask(db, { title: "Write the client proposal", priority: 2, estMin: 90, energy: "high", dueAt: at("18:00", 1) }, at("09:00", -2));
const slides = await createTask(db, { title: "Send slides to Priya", kind: "commitment", person: "Priya", estMin: 20, dueAt: at("17:00") }, at("09:00", -1));
await createTask(db, { title: "Invoice from landlord", kind: "follow_up", status: "waiting", person: "landlord" }, at("10:00", -5));
await createTask(db, { title: "Rustlings: ownership exercises", goalId: rust.id, estMin: 30 }, at("09:00", -1));
await createTask(db, { title: "Water plants", recurrence: "weekly:MO,TH", dueAt: at("19:00") }, at("09:00", -3));
await createTask(db, { title: "Book dentist appointment", estMin: 10, energy: "low" }, at("09:00", -1));
const gym = await createTask(db, { title: "Easy 5k run", goalId: fit.id, estMin: 35 }, at("06:00"));
if (past(at("07:40"))) {
  await setMode(db, "focus", { until: at("07:40"), taskId: gym.id, note: "run" }, at("07:05"));
  await updateTask(db, gym.id, { status: "done" }, at("07:40"));
}
// Earlier this week: a few completions and focus sessions so the weekly review has substance.
for (const [d, title] of [[-2, "Fix login bug"], [-2, "Reply to investors"], [-1, "Draft blog outline"], [-1, "Pay electricity bill"]] as const) {
  const t = await createTask(db, { title }, at("09:00", d));
  await updateTask(db, t.id, { status: "done" }, at("15:00", d));
}
await setMode(db, "focus", { until: at("21:45", -1), goalId: rust.id, note: "rust" }, at("21:00", -1));
await setMode(db, "focus", { until: at("07:30", -2), goalId: fit.id, note: "run" }, at("07:00", -2));

await savePlan(db, DAY, {
  priorities: [
    { taskId: proposal.id, title: "Write the client proposal", why: "due tomorrow, needs your best hours" },
    { taskId: slides.id, title: "Send slides to Priya", why: "promised for today" },
    { taskId: gym.id, title: "Easy 5k run", why: "keeps the 10k goal moving" },
  ],
  rationale: "morning brief (moderate day)",
});
await upsertCalendarEvents(db, [
  { id: "p:standup", calendarId: "primary", summary: "Team standup", start: at("10:00"), end: at("10:30") },
  { id: "p:lunch", calendarId: "primary", summary: "Lunch with Arjun", start: at("13:00"), end: at("14:00"), attendees: [{ self: true }, { email: "arjun@gmail.com", name: "Arjun" }] },
  { id: "p:review", calendarId: "primary", summary: "Design review", start: at("16:00"), end: at("17:00"), attendees: [{ self: true }, { email: "priya@acme.com", name: "Priya Sharma" }, { email: "dev@acme.com" }] },
  { id: "p:1on1", calendarId: "primary", summary: "1:1 with Maya", start: at("11:00", 1), end: at("11:30", 1), attendees: [{ self: true }, { email: "maya@studio.io", name: "Maya", internal: true }] },
]);
// People (light CRM): cadences, birthdays, last contact.
await createPerson(db, { name: "Priya Sharma", aliases: ["Priya"], relationship: "client at Acme", emails: ["priya@acme.com"], cadence: "every 2 weeks" }, at("09:00", -40));
await touchPerson(db, "Priya", at("15:00", -9), "calendar");
await createPerson(db, { name: "Asha Rao", aliases: ["Mom"], relationship: "mother", cadence: "weekly", birthday: localDate(new Date(START.getTime() + 3 * 86_400_000), TZ).slice(5) }, at("09:00", -60));
await touchPerson(db, "Mom", at("19:00", -10), "chat");
await createPerson(db, { name: "Arjun", relationship: "college friend", cadence: "monthly", emails: ["arjun@gmail.com"] }, at("09:00", -50));
await touchPerson(db, "Arjun", at("20:00", -12), "chat");
await createPerson(db, { name: "Maya Chen", aliases: ["Maya"], relationship: "manager", emails: ["maya@studio.io"] }, at("09:00", -30));
// Today's timetable, built the way the morning brief does (from 08:30, so the whole day shows).
{
  const ctx = await buildDayContext(db, at("08:30"));
  if (ctx.plan) await attachSchedule(db, ctx.plan.id, await buildSchedule(db, ctx));
}

await createNote(db, { kind: "idea", title: "AI tutor that teaches maths through stories", body: "Voice-first, adapts to the child's pace. Start with 8-year-olds.", tags: ["ai", "education"] }, at("20:00", -32));
await createNote(db, { kind: "decision", title: "AI tutor: start with Hindi", rationale: "My nephew speaks it, so there's an easy first tester.", tags: ["ai"] }, at("20:10", -30));
await createNote(db, { kind: "learning", title: "Rust: borrowing rules finally clicked", body: "Either one &mut or many & — never both at once.", tags: ["rust"] }, at("22:00", -3));
await createNote(db, { kind: "question", title: "Should Steward use Sonnet for chat to halve cost?", tags: ["steward"] }, at("12:00"));
// Memory: what Steward knows, two suggestions from the background pass, and a correction in the archive.
await remember(db, { text: "Prefers calls after 4pm; mornings are for deep work", kind: "preference", source: "stated", quote: "calls after 4 please, mornings are for deep work" }, at("09:00", -20));
await remember(db, { text: "Sister Priya lives in Pune; nephew Aarav is 8", kind: "person", source: "stated", quote: "my sister Priya in Pune" }, at("19:00", -12));
await remember(db, { text: "Runs 5k on Saturday mornings", kind: "routine", source: "stated", quote: "my Saturday morning 5k" }, at("08:00", -9));
const oldCity = await remember(db, { text: "Works from a café on Fridays", kind: "routine", source: "stated" }, at("10:00", -40));
await remember(db, { text: "Works from home on Fridays", kind: "routine", source: "stated", replaces: oldCity.memory.id }, at("10:00", -6));
await remember(db, { text: "Visiting Goa 26–29 Dec", kind: "plan", source: "stated", quote: "Goa from the 26th", expiresAt: at("23:59", 13) }, at("21:00", -2));
await remember(db, { text: "Wants to read one paper a week", kind: "preference", source: "reflection", quote: "I should read a paper every week" }, at("22:00", -1));
await remember(db, { text: "Drinks coffee only before noon", kind: "preference", source: "reflection", quote: "no coffee after lunch for me" }, at("13:00", -1));
await appendMessage(db, "user", "I was thinking the AI tutor should start with maths for 8 year olds", undefined, at("20:05", -32));

// Conversation so far today (what Telegram would show).
if (past(at("08:00"))) {
  await appendMessage(
    db,
    "assistant",
    "Good morning. Moderate day: standup, lunch with Arjun, design review at 16:00.\nFocus:\n• Write the client proposal (due tomorrow, best hours)\n• Send slides to Priya (promised today)\n• Easy 5k run\nHeads-up: 2 hours free before lunch. That's your proposal window. 👍 or tell me what to change.",
    undefined,
    at("07:02"),
    "proactive",
  );
  await appendMessage(db, "user", "👍 but I'll run first", undefined, at("07:03"));
  await appendMessage(db, "assistant", "Run first, then proposal from 08:30. Logged the run as focus for your 10k goal.", undefined, at("07:03"));
}

// Activity: a real-looking day from a Mac + iPhone, up to "now".
const { device: mac, token: macToken } = await createDevice(db, "MacBook Pro", "mac");
await authenticateDevice(db, macToken, START);
await updateDeviceHealth(db, mac.id, { agentVersion: "0.1.0", sources: { activitywatch: { status: "ok" }, browser: { status: "ok" }, screentime: { status: "ok" } } });
const { device: phone, token: phoneToken } = await createDevice(db, "iPhone", "ios");
await authenticateDevice(db, phoneToken, START);
await recordDeviceEvent(db, phone.id, { type: "wake", at: at("06:50") });
const block = (d: Date, seconds: number, app: string, domain: string | null = null, source: "mac" | "ios" = "mac") => ({
  start: d.toISOString(),
  end: new Date(d.getTime() + 15 * 60_000).toISOString(),
  seconds,
  source,
  device: source === "mac" ? "MacBook Pro" : "iPhone",
  app,
  domain,
});
const dayPlan: Array<[string, number, string, string | null, "mac" | "ios"]> = [
  ["07:45", 600, "com.burbn.instagram", null, "ios"], ["08:00", 420, "com.google.ios.youtube", null, "ios"],
  ["08:30", 780, "Cursor", null, "mac"], ["08:45", 860, "Cursor", null, "mac"], ["09:00", 700, "Brave Browser", "github.com", "mac"],
  ["09:15", 820, "Cursor", null, "mac"], ["09:30", 600, "Slack", null, "mac"], ["09:45", 840, "Cursor", null, "mac"],
  ["10:00", 900, "zoom.us", null, "mac"], ["10:15", 600, "zoom.us", null, "mac"],
  ["10:30", 500, "Brave Browser", "docs.python.org", "mac"], ["10:45", 760, "Cursor", null, "mac"], ["11:00", 820, "Cursor", null, "mac"],
  ["11:15", 400, "Brave Browser", "news.ycombinator.com", "mac"], ["11:30", 650, "Mail", null, "mac"], ["11:45", 700, "Notion", null, "mac"],
  ["12:30", 600, "com.burbn.instagram", null, "ios"], ["12:45", 500, "net.whatsapp.WhatsApp", null, "ios"],
  ["14:00", 800, "Brave Browser", "www.youtube.com", "mac"], ["14:15", 860, "Brave Browser", "www.youtube.com", "mac"],
  ["14:30", 620, "Brave Browser", "www.coursera.org", "mac"], ["14:45", 840, "Cursor", null, "mac"], ["15:00", 880, "Cursor", null, "mac"],
  ["15:15", 300, "Granola", null, "mac"], ["15:30", 820, "Cursor", null, "mac"], ["15:45", 700, "Brave Browser", "github.com", "mac"],
];
if (past(at("14:30"))) await setMode(db, "break", { until: at("14:30"), note: "lunch + a video" }, at("13:55"));
await ingestBlocks(db, dayPlan.filter(([hm]) => past(at(hm))).map(([hm, s, a, d, src]) => block(at(hm), s, a, d, src)));
// Previous days, lighter, so the week chart has shape.
for (let d = -6; d <= -1; d++) {
  const blocks = [];
  for (const [hm, app, dom, src] of [["09:00", "Cursor", null, "mac"], ["10:30", "Brave Browser", "github.com", "mac"], ["14:00", "Slack", null, "mac"], ["21:30", "Brave Browser", "www.youtube.com", "mac"], ["22:15", "com.burbn.instagram", null, "ios"]] as const) {
    for (let k = 0; k < (app === "Cursor" ? 6 : 3); k++) blocks.push(block(new Date(at(hm, d).getTime() + k * 15 * 60_000), 700 + ((d * 37 + k * 53) % 200), app, dom, src));
  }
  await ingestBlocks(db, blocks);
}

// Learning.
const rustTrack = await createTrack(db, { title: "Rust for systems tools", why: "Build faster CLIs at work", goalId: rust.id, milestones: ["Ownership & borrowing", "Traits & generics", "Error handling", "Build a CLI with clap", "Async with tokio"] });
await updateTrack(db, rustTrack.id, { completeMilestones: [0] });
const statsTrack = await createTrack(db, { title: "Statistics for product decisions", why: "Read experiments without fooling myself", milestones: ["Distributions", "A/B testing", "Bayesian basics"] });
const L = async (input: Parameters<typeof addLearningItem>[1], daysAgo = 3) => (await addLearningItem(db, input, new Date(START.getTime() - daysAgo * 86_400_000))).item;
const book = await L({ url: "https://doc.rust-lang.org/book/ch04-00-understanding-ownership.html", title: "The Rust Book, ch. 4: Ownership", siteName: "doc.rust-lang.org", type: "article", estMin: 35, trackId: rustTrack.id, milestoneIndex: 0 }, 9);
await updateLearningItem(db, book.id, { status: "done", takeaway: "One &mut or many & — never both at the same time." }, at("22:00", -2));
const traits = await L({ url: "https://doc.rust-lang.org/rust-by-example/trait.html", title: "Rust By Example: Traits", siteName: "doc.rust-lang.org", type: "article", estMin: 25, trackId: rustTrack.id });
await updateLearningItem(
  db,
  traits.id,
  {
    status: "in_progress",
    sessionGoal: "Write a small trait with a default method and implement it for two types, so you can explain when to reach for generics vs trait objects.",
    checkQuestions: ["What does a default method on a trait buy you?", "When would you pick a trait object over a generic?"],
  },
  START,
);
await L({ url: "https://github.com/rust-lang/rustlings", title: "Rustlings exercises", siteName: "GitHub", type: "project", estMin: 180, trackId: rustTrack.id });
await L({ url: "https://www.youtube.com/watch?v=rAl-9HwD858", title: "Crust of Rust: Lifetime Annotations", siteName: "YouTube", author: "Jon Gjengset", type: "video", estMin: 93, trackId: rustTrack.id, source: "youtube" });
await L({ url: "https://exercism.org/tracks/rust", title: "Exercism Rust track", siteName: "exercism.org", type: "project", estMin: 60, trackId: rustTrack.id, status: "suggested", reason: "Hands-on practice for traits & generics, your next milestone", source: "recommendation" }, 0);
await L({ url: "https://www.evanmiller.org/ab-testing/sample-size.html", title: "Evan Miller: How not to run an A/B test", siteName: "evanmiller.org", type: "article", estMin: 12, trackId: statsTrack.id, milestoneIndex: 1 });
await L({ url: "https://seeing-theory.brown.edu/", title: "Seeing Theory: visual probability", siteName: "brown.edu", type: "course", estMin: 120 }, 41);
await L({ url: "https://paulgraham.com/greatwork.html", title: "How to Do Great Work", siteName: "paulgraham.com", type: "article", estMin: 55, note: "weekend read" }, 1);

// Weekly review state: this week's agreed priorities, one confirmed and one proposed pattern.
const ws = weekStartOf(DAY, 1);
await saveWeeklyPlan(db, ws, { priorities: [{ title: "Ship Steward Phase 4", goalId: undefined }, { title: "Rust: finish traits", goalId: rust.id }, { title: "Run 3×", goalId: fit.id }], accepted: true });
await saveWeeklyPlan(db, nextWeekStart(ws), { priorities: [{ title: "Client proposal follow-through" }, { title: "Rust: error handling" }], accepted: false });
const known = await proposeInsight(db, { text: "Deep work holds best before lunch", evidence: "5 of 6 planned mornings done" });
await respondInsight(db, known.id, "confirm");
await proposeInsight(db, { text: "Unplanned YouTube clusters after 21:00", evidence: "≈45 min/night on 5 of 6 nights" });

// Usage history + audit log.
for (let d = 13; d >= 0; d--) {
  for (const [route, n, unit] of [["chat", 6 + ((d * 7) % 9), 0.018], ["morning_brief", 1, 0.03], ["evening_checkout", 1, 0.025], ["observer", 2 + (d % 3), 0.012], ["decide", 4, 0.0004]] as const) {
    await recordUsage(db, { route, model: "claude-opus-5-5", inputTokens: 4000 * n, outputTokens: 400 * n, cacheReadTokens: 9000 * n, cacheWriteTokens: 0, costUsd: unit * n });
    await db.execute(sql`update llm_usage set created_at = ${new Date(START.getTime() - d * 86_400_000 - 3_600_000).toISOString()}::timestamptz where id = (select max(id) from llm_usage)`);
  }
}
await logToolCall(db, "create_task", { title: "Send slides to Priya" }, true, "Created: Send slides to Priya · commitment · due today 17:00");
await logToolCall(db, "save_note", { kind: "idea" }, true, "Saved idea: AI tutor that teaches maths through stories #ai #education");

// ---------- Brains: live (real Claude) or scripted ----------
const client = LIVE
  ? createClaudeClient({ kind: BEDROCK ? "bedrock" : "anthropic", awsRegion: process.env.AWS_REGION, awsProfile: process.env.AWS_PROFILE })
  : null;
const researchClient = BEDROCK && process.env.ANTHROPIC_API_KEY ? createClaudeClient({ kind: "anthropic" }) : undefined;
const env = {
  TELEGRAM_BOT_TOKEN: "preview:preview-preview-preview",
  TELEGRAM_ALLOWED_CHAT_ID: 1,
  DATABASE_URL: "postgres://preview",
  PORT,
  DAILY_LLM_BUDGET_USD: BUDGET,
  PROACTIVE_DAILY_BUDGET_USD: Math.min(0.4, BUDGET / 2),
  LOG_LEVEL: "warn",
  APP_SECRET: SECRET,
  PUBLIC_URL,
  NACE_API_KEY: process.env.NACE_API_KEY,
  STEWARD_PROVIDER: BEDROCK ? "bedrock" : "anthropic",
  AWS_REGION: process.env.AWS_REGION,
  AWS_PROFILE: process.env.AWS_PROFILE,
} satisfies Env;
// Dashboard-managed settings, seeded like a finished setup (nothing locked by env, so the forms are editable).
const config = await RuntimeConfig.load(store, {});
await config.update("limits", { dailyBudgetUsd: BUDGET, proactiveBudgetUsd: Math.min(0.4, BUDGET / 2) });
await config.update("telegram", { chatId: 1 }, { internal: true });
const limits = () => config.limits();
const jobDeps: JobDeps | null = client ? { env, limits, db, client, notifier, store, google: { publicUrl: PUBLIC_URL }, log, onChange: () => bus.emit("all") } : null;
const llm = client ? { db, client, researchClient, dailyBudgetUsd: BUDGET, now } : null;

type Live = { onProgress: (e: TurnProgress) => void; signal: AbortSignal };
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

/**
 * SCRIPTED mode: a turn that plays out like a real one (thinking summary, a few tool steps, the reply
 * streaming in) so the dashboard's live chat view can be seen without a key. Stop works too.
 */
async function demoTurn(text: string, live?: Live): Promise<string> {
  await appendMessage(db, "user", text, undefined, now());
  const reply =
    "(demo mode) Here's what a turn looks like: I searched memory, checked your tasks and saved a note. Restart with ANTHROPIC_API_KEY set (npm run preview) to talk to the real Steward on this demo data with a $1 budget.";
  const say = async (kind: "thinking" | "text", words: string, pace: number) => {
    for (const w of words.split(/(?<= )/)) {
      if (live?.signal.aborted) return;
      live?.onProgress({ kind, delta: w });
      await sleep(pace, live?.signal);
    }
  };
  const step = async (id: string, tool: string, ms: number) => {
    if (live?.signal.aborted) return;
    live?.onProgress({ kind: "step", id, tool, label: stepLabel(tool), status: "running" });
    await sleep(ms, live?.signal);
    if (!live?.signal.aborted) live?.onProgress({ kind: "step", id, tool, label: stepLabel(tool), status: "ok", ms });
  };
  if (live) {
    await say("thinking", "The user wants their memories tidied up. I should first **search memory** for what's there, then check open tasks that mention it, and save one note so it sticks. ", 120);
    await step("d1", "recall", 1400);
    await step("d2", "list_tasks", 900);
    await say("thinking", "Two memories overlap; I'll keep the newer one. ", 120);
    await step("d3", "remember", 2400);
    await say("text", reply, 90);
  }
  const final = live?.signal.aborted ? "(stopped)" : reply;
  const saved = await appendMessage(db, "assistant", final, undefined, now());
  // A trace like respond() writes, so the reply shows its folded steps.
  if (live)
    await recordTrace(db, {
      at: now(),
      channel: "dashboard",
      route: "chat",
      model: "demo",
      assistantMessageId: saved.id,
      tools: [
        { name: "recall", ok: true, ms: 1400 },
        { name: "list_tasks", ok: true, ms: 900 },
        { name: "remember", ok: true, ms: 2400 },
      ],
    });
  bus.emit("messages");
  return final;
}

const chat = async (text: string, _images?: unknown, live?: Live): Promise<string> => {
  if (!llm) return demoTurn(text, live);
  const r = await respond(
    {
      ...llm,
      capture: async (url, o) => {
        const c = await captureLink({ db, client: llm.client, dailyBudgetUsd: BUDGET }, url, { note: o.note, trackId: o.trackId, source: "chat", now: now() });
        return `${c.duplicate ? "Already saved" : "Saved"}: ${shortId(c.item.id)} "${c.item.title}" → ${c.item.status}`;
      },
      recommend: async (trackId) => (await recommendNext(llm, trackId, now())).map((i) => `• ${i.title}: ${i.reason}`).join("\n") || "Nothing new.",
      ...(live && { onProgress: live.onProgress, signal: live.signal }),
    },
    text,
    { channel: "dashboard" },
  );
  bus.emit("all");
  return r.text;
};

// Settings → Updates: a canned "newer release" and a host auto-update status (no call to GitHub).
const demoState = mkdtempSync(join(tmpdir(), "steward-preview-state-"));
writeFileSync(
  join(demoState, STATUS_FILE),
  JSON.stringify({ enabled: true, policy: "minor", scheduler: "systemd-user", at: "04:17", command: "/home/you/steward/steward", lastRun: new Date(now().getTime() - 5 * 3_600_000).toISOString(), lastResult: "up-to-date", message: "On v0.2.0, the newest release." }),
);
const updates = new UpdateChecker({
  store,
  enabled: () => true,
  env: { STEWARD_BUILD_VERSION: "0.2.0", STEWARD_INSTALL: "installer", STEWARD_HOST_STATE_DIR: demoState },
  packageVersion: "0.2.0",
  now,
  fetch: async () =>
    new Response(
      JSON.stringify({
        tag_name: "v0.3.0",
        published_at: now().toISOString(),
        body: "### Added\n- Demo release notes, shown as plain text.\n- <b>HTML</b> and [links](https://example.com) are flattened.",
      }),
      { status: 200 },
    ),
});
await updates.check();

// Model connections: the real manager, but no provider env keys and no network (adding a key shows the provider error path).
const models = await ModelsManager.load({
  db,
  secret: SECRET,
  config,
  store,
  log,
  env: {},
  fetch: async () => new Response(JSON.stringify({ error: { message: "the preview doesn't call model providers" } }), { status: 503, headers: { "content-type": "application/json" } }),
});

const app = createHttpApp({
  db,
  env,
  store,
  updates,
  models,
  google: { publicUrl: PUBLIC_URL },
  log,
  bus,
  now,
  chat,
  capture: (url, note) => captureLink({ db, client: llm?.client, dailyBudgetUsd: BUDGET }, url, { note, source: "dashboard", now: now() }),
  recommend: llm ? (trackId) => recommendNext(llm, trackId, now()) : undefined,
  ritual: async (kind) => {
    if (!jobDeps) {
      const text = {
        morning: "(demo) Your morning brief would arrive here.",
        evening: "(demo) Your evening check-out would arrive here.",
        weekly: "(demo) Your weekly review would arrive here.",
        digest: "(demo) This week's discovery picks would arrive here.",
      }[kind];
      await notifier.send(`${text} Set ANTHROPIC_API_KEY to generate the real one.`);
      return "demo";
    }
    return kind === "weekly" ? runWeeklyReview(jobDeps, now()) : kind === "digest" ? runDigest(jobDeps, now()) : runRitual(jobDeps, kind, now());
  },
  webDist: fileURLToPath(new URL("../apps/web/dist", import.meta.url)),
  config,
  system: {
    status: () => ({
      claude: {
        label: client ? providerOf(client).label : "Claude API",
        ready: LIVE,
        error: LIVE ? undefined : "Demo mode: restart the preview with ANTHROPIC_API_KEY set to talk to the real Steward.",
        research: Boolean(researchClient) || (client ? providerOf(client).webSearch : true),
      },
      embeddings: { model: null },
      telegram: { state: "running", username: "steward_demo_bot", chatLinked: config.get("telegram").chatId !== undefined, chatLockedByEnv: false },
      whatsapp: {
        state: config.get("whatsapp").enabled === "on" ? "unlinked" : "off",
        ownerNumber: config.get("whatsapp").ownerNumber,
        error: config.get("whatsapp").enabled === "on" ? "The preview can't link a real WhatsApp number; run the server for that." : undefined,
      },
    }),
    linkWhatsApp: async () => {
      throw new Error("The preview can't link a real WhatsApp number. Run the server (npm run dev) to link one.");
    },
    linkTelegram: () => ({ code: "demo1234", url: "https://t.me/steward_demo_bot?start=link-demo1234", expiresInMin: 15 }),
    unlinkTelegram: () => config.update("telegram", { chatId: null }, { internal: true }),
    validateTelegramToken: async () => "steward_demo_bot",
    testClaude: async () => {
      if (!client) throw new Error("Demo mode: no Claude credentials in this preview.");
      return `${providerOf(client).label} is configured (preview doesn't spend on a test call).`;
    },
  },
});
serve({ fetch: app.fetch, port: PORT });

// ---------- Things happening on their own ----------
// Activity keeps flowing in (both modes), one block per minute for the current slot.
const apps = [["Cursor", null], ["Brave Browser", "github.com"], ["Cursor", null], ["Slack", null], ["Brave Browser", "docs.rs"]] as const;
let tick = 0;
setInterval(() => {
  const t = now();
  const slot = new Date(t.getTime() - (t.getTime() % (15 * 60_000)));
  const [a, d] = apps[tick++ % apps.length]!;
  void ingestBlocks(db, [block(slot, Math.min(900, 120 + (tick % 7) * 110), a, d)]).then(() => bus.emit("activity"));
}, 60_000);

if (jobDeps && llm) {
  // The real proactive engine, every minute (the server does every 5).
  const decider = createDecider(llm, { naceApiKey: env.NACE_API_KEY });
  const runTick = async () => {
    try {
      const r = await observerTick({ ...llm, decider, notify: notifier, proactiveBudgetUsd: env.PROACTIVE_DAILY_BUDGET_USD });
      if (r.due || r.sent.length) bus.emit("matters");
      if (r.sent.length) console.log(`observer: sent ${r.sent.join(", ")}`);
    } catch (err) {
      console.warn("observer tick failed:", (err as Error).message);
    }
  };
  setTimeout(runTick, 3_000);
  setInterval(runTick, 60_000);
  setInterval(() => void classifyUnknown(llm).catch(() => {}), 10 * 60_000);
} else {
  // Scripted: what a real afternoon looks like, one beat at a time.
  const beats: Array<() => Promise<void>> = [
    async () => {
      const { matter } = await upsertMatter(db, {
        key: `due_soon:${slides.id}`, type: "due_soon", impact: "medium", deadline: slides.dueAt, taskId: slides.id,
        evidence: { due: slides.dueAt }, summary: 'Promise to Priya "Send slides to Priya" is due today 17:00',
      }, now());
      const prep = "Draft: Hi Priya, attaching the slides from Tuesday. Slide 6 has the revised numbers. Happy to walk through them tomorrow.\n• Export as PDF\n• Attach and send";
      await setPrepared(db, matter.id, prep);
      await db.update(matters).set({ state: "offered", offeredAt: now() }).where(eq(matters.id, matter.id));
      await notifier.send(`Your promise to Priya is due at 17:00 and the design review starts at 16:00, so now's the window.\n\n${prep}`);
    },
    async () => {
      const r = await addLearningItem(db, { url: "https://fasterthanli.me/articles/a-half-hour-to-learn-rust", title: "A half-hour to learn Rust", siteName: "fasterthanli.me", type: "article", estMin: 30, trackId: rustTrack.id, source: "telegram" }, now());
      await appendMessage(db, "user", "https://fasterthanli.me/articles/a-half-hour-to-learn-rust", undefined, now());
      await notifier.send(`📚 ${r.item.title}\narticle · 30 min · queued in Rust for systems tools`);
      bus.emit("learning");
    },
    async () => {
      await updateTask(db, slides.id, { status: "done" }, now());
      await appendMessage(db, "user", "sent the slides to priya", undefined, now());
      await appendMessage(db, "assistant", "Nice, marked done. That's 2 of today's 3 priorities. The proposal is left: want 45 minutes on it before the design review?", undefined, now());
      bus.emit("all");
    },
    async () => {
      await setMode(db, "focus", { until: new Date(now().getTime() + 45 * 60_000), taskId: proposal.id, note: "proposal" }, now());
      await notifier.send("🎯 Focus on until " + new TZDate(new Date(now().getTime() + 45 * 60_000), TZ).toTimeString().slice(0, 5) + ". I'll hold everything that isn't urgent.");
      bus.emit("all");
    },
  ];
  let beat = 0;
  const playNext = () => void beats[beat++]?.().catch((e) => console.warn(e));
  setTimeout(playNext, 15_000);
  const timer = setInterval(() => (beat < beats.length ? playNext() : clearInterval(timer)), 25_000);
}

const links = await Promise.all(
  ["/", "/review", "/learning", "/time", "/inbox", "/brain", "/usage", "/connectors"].map(async (p) => `${await createLoginLink(db, PUBLIC_URL, now())}&next=${p}`),
);
console.log(
  `Steward preview on ${PUBLIC_URL} (${TZ}${shiftMs ? `, clock shifted to the afternoon` : ""})\n` +
    "Mode: " + (client ? "LIVE: real Claude via " + providerOf(client).label + " on demo data, $" + BUDGET + "/day budget" : "SCRIPTED: no credentials; demo events will play out. Set ANTHROPIC_API_KEY (or STEWARD_PROVIDER=bedrock + AWS_REGION) for the real thing.") + "\n" +
    `Sign in (one-time links):\n${links.join("\n")}`,
);
