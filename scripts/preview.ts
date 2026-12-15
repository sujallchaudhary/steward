/**
 * Dashboard preview with demo data: in-memory Postgres (PGlite), no Docker, no Telegram, no API key.
 *   npm run web:build && npm run preview
 * Prints a sign-in link. The chat panel answers with a canned reply (no model is called).
 */
import { serve } from "@hono/node-server";
import {
  appendMessage,
  createGoal,
  createNote,
  createTask,
  logToolCall,
  matters,
  recordUsage,
  savePlan,
  updateProfile,
  updateTask,
  upsertCalendarEvents,
  upsertMatter,
  setPrepared,
  ingestBlocks,
  createDevice,
  authenticateDevice,
  updateDeviceHealth,
  recordDeviceEvent,
  setMode,
  addLearningItem,
  createTrack,
  updateLearningItem,
  updateTrack,
  localDate,
  localToDate,
} from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { fileURLToPath } from "node:url";
import { createHttpApp, createLoginLink } from "../apps/server/src/http.ts";
import { IntegrationStore } from "../apps/server/src/integrations/store.ts";
import { captureLink } from "../apps/server/src/capture.ts";

const PORT = Number(process.env.PORT ?? 8787);
const PUBLIC_URL = `http://localhost:${PORT}`;
const TZ = process.env.PREVIEW_TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
const SECRET = "preview-secret-preview-secret-0000";
// The demo pretends it's 16:30 local today, so "today" looks lived-in whenever you run it.
const realNow = new Date();
const now = localToDate(localDate(realNow, TZ), "16:30", TZ);
const day = localDate(now, TZ);
const at = (hhmm: string, offsetDays = 0) => localToDate(localDate(new Date(now.getTime() + offsetDays * 86_400_000), TZ), hhmm, TZ);

const { db } = await createTestDb();
await updateProfile(db, {
  timezone: TZ,
  onboardedAt: now,
  manualMd: "- Works best on deep work before lunch.\n- Gets derailed by YouTube after 9pm.\n- Wants blunt, short feedback.",
  settings: { wakeTime: "07:00", sleepTime: "23:30" },
});

const rust = await createGoal(db, { title: "Learn Rust", why: "Build faster tools at work", area: "learning", horizon: "quarter" });
const fit = await createGoal(db, { title: "Run a 10k", why: "Energy and headspace", area: "health" });
await createGoal(db, { title: "Ship Steward v1", why: "Use it daily", area: "career", horizon: "week" });

const proposal = await createTask(db, { title: "Write the client proposal", priority: 2, estMin: 90, energy: "high", dueAt: at("18:00", 1) }, now);
const slides = await createTask(db, { title: "Send slides to Priya", kind: "commitment", person: "Priya", estMin: 20, dueAt: at("17:00") }, now);
await createTask(db, { title: "Invoice from landlord", kind: "follow_up", status: "waiting", person: "landlord" }, new Date(now.getTime() - 5 * 86_400_000));
await createTask(db, { title: "Rustlings: ownership exercises", goalId: rust.id.slice(0, 8), estMin: 30 }, now);
await createTask(db, { title: "Water plants", recurrence: "weekly:MO,TH", dueAt: at("19:00") }, now);
const gym = await createTask(db, { title: "Easy 5k run", goalId: fit.id.slice(0, 8), estMin: 35 }, now);
await updateTask(db, gym.id, { status: "done" }, at("07:40"));

await savePlan(db, day, {
  priorities: [
    { taskId: proposal.id, title: "Write the client proposal", why: "due tomorrow, needs your best hours" },
    { taskId: slides.id, title: "Send slides to Priya", why: "promised for today" },
    { taskId: gym.id, title: "Easy 5k run", why: "keeps the 10k goal moving" },
  ],
  rationale: "morning brief (moderate day)",
});

await upsertCalendarEvents(db, [
  { id: "p:standup", calendarId: "primary", summary: "Team standup", start: at("10:00"), end: at("10:30") },
  { id: "p:lunch", calendarId: "primary", summary: "Lunch with Arjun", start: at("13:00"), end: at("14:00") },
  { id: "p:review", calendarId: "primary", summary: "Design review", start: at("16:00"), end: at("17:00") },
]);

await createNote(db, { kind: "idea", title: "AI tutor that teaches maths through stories", body: "Voice-first, adapts to the child's pace. Start with 8-year-olds.", tags: ["ai", "education"] }, new Date(now.getTime() - 32 * 86_400_000));
await createNote(db, { kind: "decision", title: "AI tutor: start with Hindi", rationale: "My nephew speaks it, so there's an easy first tester.", tags: ["ai"] }, new Date(now.getTime() - 30 * 86_400_000));
await createNote(db, { kind: "learning", title: "Rust: borrowing rules finally clicked", body: "Either one &mut or many & — never both at once.", tags: ["rust"] }, new Date(now.getTime() - 3 * 86_400_000));
await createNote(db, { kind: "question", title: "Should Steward use Sonnet for chat to halve cost?", tags: ["steward"] }, now);
await appendMessage(db, "user", "I was thinking the AI tutor should start with maths for 8 year olds", undefined, new Date(now.getTime() - 32 * 86_400_000));

const { matter } = await upsertMatter(db, {
  key: `due_soon:${slides.id}`, type: "due_soon", impact: "medium", deadline: at("17:00"), taskId: slides.id,
  evidence: { due: at("17:00") }, summary: 'Promise to Priya "Send slides to Priya" is due today 17:00',
}, now);
await setPrepared(db, matter.id, "Draft: Hi Priya, attaching the slides from Tuesday. Slide 6 has the revised numbers. Happy to walk through them tomorrow.\n• Export as PDF\n• Attach and send");
await db.update(matters).set({ state: "offered", offeredAt: now }).where(eq(matters.id, matter.id));
const { matter: g } = await upsertMatter(db, {
  key: `goal_neglected:${rust.id}`, type: "goal_neglected", impact: "low", evidence: { week: 1 }, summary: 'Goal "Learn Rust" untouched for 11 days',
}, now);
await setPrepared(db, g.id, "One 30-minute step: finish the Rustlings ownership section (exercises 1–4).");

const routes = ["chat", "morning_brief", "evening_checkout", "observer", "decide"];
for (let d = 13; d >= 0; d--) {
  const when = new Date(now.getTime() - d * 86_400_000);
  for (const [i, route] of routes.entries()) {
    const n = route === "chat" ? 6 + ((d * 7) % 9) : route === "observer" ? 2 + (d % 3) : 1;
    const cost = route === "chat" ? 0.018 * n : route === "decide" ? 0.0004 * n : [0, 0.03, 0.025, 0.012][i]! * n;
    await recordUsage(db, { route, model: "claude-opus-5-5", inputTokens: 4000 * n, outputTokens: 400 * n, cacheReadTokens: 9000 * n, cacheWriteTokens: 0, costUsd: cost });
    await db.execute(sql`update llm_usage set created_at = ${when.toISOString()}::timestamptz where id = (select max(id) from llm_usage)`);
  }
}
await logToolCall(db, "create_task", { title: "Send slides to Priya" }, true, "Created: Send slides to Priya · commitment · inbox · due today 17:00");
await logToolCall(db, "save_note", { kind: "idea" }, true, "Saved idea: AI tutor that teaches maths through stories #ai #education");
await logToolCall(db, "update_task", { id: "ffffffff" }, false, 'No record with id "ffffffff"');

// --- Activity (Phase 2): a realistic morning/afternoon from a Mac + iPhone ---
const { device: mac, token: macToken } = await createDevice(db, "MacBook Pro", "mac");
await authenticateDevice(db, macToken, now);
await updateDeviceHealth(db, mac.id, {
  agentVersion: "0.1.0",
  sources: {
    activitywatch: { status: "ok", lastEventAt: now.toISOString() },
    browser: { status: "ok" },
    screentime: { status: "ok", lastEventAt: now.toISOString() },
  },
});
const { device: phone, token: phoneToken } = await createDevice(db, "iPhone", "ios");
await authenticateDevice(db, phoneToken, now);
await recordDeviceEvent(db, phone.id, { type: "wake", at: at("06:50") });
const block = (hhmm: string, seconds: number, app: string, domain: string | null = null, source: "mac" | "ios" = "mac") => ({
  start: at(hhmm).toISOString(),
  end: new Date(at(hhmm).getTime() + 15 * 60_000).toISOString(),
  seconds,
  source,
  device: source === "mac" ? "MacBook Pro" : "iPhone",
  app,
  domain,
});
const plan: Array<[string, number, string, string | null, "mac" | "ios"]> = [
  ["07:00", 600, "com.burbn.instagram", null, "ios"],
  ["07:15", 420, "com.google.ios.youtube", null, "ios"],
  ["08:30", 780, "Cursor", null, "mac"], ["08:45", 860, "Cursor", null, "mac"], ["09:00", 700, "Brave Browser", "github.com", "mac"],
  ["09:15", 820, "Cursor", null, "mac"], ["09:30", 600, "Slack", null, "mac"], ["09:45", 840, "Cursor", null, "mac"],
  ["10:00", 900, "zoom.us", null, "mac"], ["10:15", 600, "zoom.us", null, "mac"],
  ["10:30", 500, "Brave Browser", "docs.python.org", "mac"], ["10:45", 760, "Cursor", null, "mac"], ["11:00", 820, "Cursor", null, "mac"],
  ["11:15", 400, "Brave Browser", "news.ycombinator.com", "mac"], ["11:30", 650, "Mail", null, "mac"], ["11:45", 700, "Notion", null, "mac"],
  ["12:30", 600, "com.burbn.instagram", null, "ios"], ["12:45", 500, "net.whatsapp.WhatsApp", null, "ios"],
  ["14:00", 800, "Brave Browser", "www.youtube.com", "mac"], ["14:15", 860, "Brave Browser", "www.youtube.com", "mac"],
  ["14:30", 620, "Brave Browser", "www.coursera.org", "mac"], ["14:45", 840, "Cursor", null, "mac"], ["15:00", 880, "Cursor", null, "mac"],
  ["15:15", 300, "Granola", null, "mac"],
];
await setMode(db, "break", { until: at("14:30"), note: "lunch + a video" }, at("13:55"));
await setMode(db, "focus", { until: at("16:00"), note: "proposal" }, at("14:40"));
await ingestBlocks(db, plan.map(([hm, s, a, d, src]) => block(hm, s, a, d, src)));

// --- Learning (Phase 3) ---
const rustTrack = await createTrack(db, {
  title: "Rust for systems tools",
  why: "Build faster CLIs at work",
  goalId: rust.id,
  milestones: ["Ownership & borrowing", "Traits & generics", "Error handling", "Build a CLI with clap", "Async with tokio"],
});
await updateTrack(db, rustTrack.id, { completeMilestones: [0] });
const statsTrack = await createTrack(db, { title: "Statistics for product decisions", why: "Read experiments without fooling myself", milestones: ["Distributions", "A/B testing", "Bayesian basics"] });
const L = async (input: Parameters<typeof addLearningItem>[1], daysAgo = 3) =>
  (await addLearningItem(db, input, new Date(now.getTime() - daysAgo * 86_400_000))).item;
const book = await L({ url: "https://doc.rust-lang.org/book/ch04-00-understanding-ownership.html", title: "The Rust Book, ch. 4: Ownership", siteName: "doc.rust-lang.org", type: "article", estMin: 35, trackId: rustTrack.id }, 9);
await updateLearningItem(db, book.id, { status: "done", takeaway: "One &mut or many & — never both at the same time." }, new Date(now.getTime() - 2 * 86_400_000));
const traits = await L({ url: "https://doc.rust-lang.org/rust-by-example/trait.html", title: "Rust By Example: Traits", siteName: "doc.rust-lang.org", type: "article", estMin: 25, trackId: rustTrack.id });
await updateLearningItem(db, traits.id, { status: "in_progress" }, now);
await L({ url: "https://github.com/rust-lang/rustlings", title: "Rustlings exercises", siteName: "GitHub", type: "project", estMin: 180, trackId: rustTrack.id });
await L({ url: "https://www.youtube.com/watch?v=rAl-9HwD858", title: "Crust of Rust: Lifetime Annotations", siteName: "YouTube", author: "Jon Gjengset", type: "video", estMin: 93, trackId: rustTrack.id, source: "youtube" });
await L({ url: "https://exercism.org/tracks/rust", title: "Exercism Rust track", siteName: "exercism.org", type: "project", estMin: 60, trackId: rustTrack.id, status: "suggested", reason: "Hands-on practice for traits & generics, your next milestone", source: "recommendation" }, 0);
await L({ url: "https://www.evanmiller.org/ab-testing/sample-size.html", title: "Evan Miller: How not to run an A/B test", siteName: "evanmiller.org", type: "article", estMin: 12, trackId: statsTrack.id });
await L({ url: "https://seeing-theory.brown.edu/", title: "Seeing Theory: visual probability", siteName: "brown.edu", type: "course", estMin: 120 }, 41);
await L({ url: "https://www.youtube.com/watch?v=aircAruvnKk", title: "3Blue1Brown: But what is a neural network?", siteName: "YouTube", type: "video", estMin: 19, source: "youtube" }, 5);
await L({ url: "https://paulgraham.com/greatwork.html", title: "How to Do Great Work", siteName: "paulgraham.com", type: "article", estMin: 55, note: "weekend read" }, 1);

const app = createHttpApp({
  db,
  env: { APP_SECRET: SECRET, PUBLIC_URL, DAILY_LLM_BUDGET_USD: 2, PROACTIVE_DAILY_BUDGET_USD: 0.5, NACE_API_KEY: undefined, TELEGRAM_ALLOWED_CHAT_ID: 1 },
  store: new IntegrationStore(db, SECRET),
  google: { publicUrl: PUBLIC_URL },
  log: pino({ level: "warn" }),
  // Real link capture (safe fetch + metadata); no track guessing in the preview (no API key).
  capture: (url, note) => captureLink({ db }, url, { note, source: "dashboard", now }),
  chat: async (text) => `(preview) I'd handle: "${text}". Connect a real API key and Telegram to talk to Steward.`,
  webDist: fileURLToPath(new URL("../apps/web/dist", import.meta.url)),
  anthropicConfigured: false,
  now: () => now,
});
serve({ fetch: app.fetch, port: PORT });
const links = await Promise.all(["/", "/learning", "/time", "/tasks", "/brain", "/inbox", "/usage", "/connectors"].map(async (p) => `${await createLoginLink(db, PUBLIC_URL, now)}&next=${p}`));
console.log(`Steward preview on ${PUBLIC_URL} (${TZ})\nSign in (one-time links):\n${links.join("\n")}`);
