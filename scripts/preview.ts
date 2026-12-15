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
  localDate,
  localToDate,
} from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { fileURLToPath } from "node:url";
import { createHttpApp, createLoginLink } from "../apps/server/src/http.ts";
import { IntegrationStore } from "../apps/server/src/integrations/store.ts";

const PORT = Number(process.env.PORT ?? 8787);
const PUBLIC_URL = `http://localhost:${PORT}`;
const TZ = process.env.PREVIEW_TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
const SECRET = "preview-secret-preview-secret-0000";
const now = new Date();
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

const app = createHttpApp({
  db,
  env: { APP_SECRET: SECRET, PUBLIC_URL, DAILY_LLM_BUDGET_USD: 2, PROACTIVE_DAILY_BUDGET_USD: 0.5, NACE_API_KEY: undefined, TELEGRAM_ALLOWED_CHAT_ID: 1 },
  store: new IntegrationStore(db, SECRET),
  google: { publicUrl: PUBLIC_URL },
  log: pino({ level: "warn" }),
  chat: async (text) => `(preview) I'd handle: "${text}". Connect a real API key and Telegram to talk to Steward.`,
  webDist: fileURLToPath(new URL("../apps/web/dist", import.meta.url)),
  anthropicConfigured: false,
});
serve({ fetch: app.fetch, port: PORT });
const links = await Promise.all(["/", "/tasks", "/brain", "/inbox", "/usage", "/connectors"].map(async (p) => `${await createLoginLink(db, PUBLIC_URL)}&next=${p}`));
console.log(`Steward preview on ${PUBLIC_URL} (${TZ})\nSign in (one-time links):\n${links.join("\n")}`);
