/**
 * Background work on pg-boss (Postgres-backed queue; no Redis):
 *   observer-tick     every 5 min — proactive engine (no model call unless something is due)
 *   ritual-morning    user's morning brief time, in their timezone
 *   ritual-evening    user's evening check-out time
 *   calendar-sync     every 10 min when Google is connected
 *   schedules-sync    every 15 min — re-applies ritual times after the user changes them
 */
import type Anthropic from "@anthropic-ai/sdk";
import {
  weeklyReview,
  classifyUnknown,
  type Notifier,
  type RitualResult,
  createDecider,
  eveningCheckout,
  morningBrief,
  observerTick,
} from "@steward/brain";
import { type DB, currentMode, getProfile, localDate, logNudge, nudgeSent, pruneActivity, shortId, storeDayReview } from "@steward/core";
import { TZDate } from "@date-fns/tz";
import { PgBoss } from "pg-boss";
import type { Logger } from "pino";
import type { Env } from "./env.ts";
import { type GoogleConfig, googleConfigured, learnLaterVideoIds, syncGoogleCalendar } from "./integrations/google.ts";
import { captureLink } from "./capture.ts";
import { learningItems } from "@steward/core";
import { inArray } from "drizzle-orm";
import type { IntegrationStore } from "./integrations/store.ts";

export const QUEUES = {
  tick: "observer-tick",
  morning: "ritual-morning",
  evening: "ritual-evening",
  calendar: "calendar-sync",
  schedules: "schedules-sync",
  classify: "activity-classify",
  youtube: "youtube-sync",
  weekly: "ritual-weekly",
  maintenance: "maintenance",
} as const;

export const cronAt = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return `${m ?? 0} ${h ?? 8} * * *`;
};

export interface JobDeps {
  env: Env;
  db: DB;
  client: Anthropic;
  notifier: Notifier;
  store: IntegrationStore;
  google: GoogleConfig;
  log: Logger;
  /** Data changed in the background (live dashboard updates). */
  onChange?: () => void;
}

export async function naceKey(deps: Pick<JobDeps, "env" | "store">): Promise<string | undefined> {
  const stored = await deps.store.get<{ apiKey: string }>("nace").catch(() => null);
  return stored?.credentials?.apiKey ?? deps.env.NACE_API_KEY;
}

/** Morning/evening rituals with idempotency (once per local day) and mode rules. */
export async function runRitual(deps: JobDeps, kind: "morning" | "evening", now = new Date()): Promise<string> {
  const profile = await getProfile(deps.db);
  const day = localDate(now, profile.timezone);
  const key = `ritual:${kind}:${day}`;
  if (await nudgeSent(deps.db, key)) return "already sent";
  const mode = await currentMode(deps.db, now);
  if (mode && (mode.kind === "paused" || mode.kind === "off")) return `skipped (${mode.kind})`;

  const llm = { db: deps.db, client: deps.client, dailyBudgetUsd: deps.env.DAILY_LLM_BUDGET_USD };
  const result: RitualResult = kind === "morning" ? await morningBrief(llm, now) : await eveningCheckout(llm, now);
  const buttons =
    kind === "morning"
      ? [[{ text: "👍 Looks good", data: "r:morning:ok" }, { text: "✏️ Change it", data: "r:morning:edit" }]]
      : undefined;
  const id = await deps.notifier.send(result.text, buttons);
  await logNudge(deps.db, { type: "ritual", key, message: result.text, sentAt: now, telegramMessageId: id });
  return result.fallback ? "sent (fallback)" : "sent";
}

export async function startJobs(deps: JobDeps): Promise<PgBoss> {
  const { log } = deps;
  const boss = new PgBoss({ connectionString: deps.env.DATABASE_URL, schema: "pgboss" });
  boss.on("error", (err) => log.error({ err }, "pg-boss error"));
  await boss.start();

  for (const name of Object.values(QUEUES)) {
    // "stately": at most one queued + one active, so a slow tick never piles up behind itself.
    await boss.createQueue(name, { policy: "stately", retryLimit: 2, retryDelay: 60, expireInSeconds: 600 });
  }

  const applyRitualSchedules = async () => {
    const p = await getProfile(deps.db);
    await boss.schedule(QUEUES.morning, cronAt(p.settings.morningBriefTime), null, { tz: p.timezone });
    await boss.schedule(QUEUES.evening, cronAt(p.settings.eveningCheckoutTime), null, { tz: p.timezone });
    await boss.schedule(QUEUES.weekly, cronAt(p.settings.weeklyReviewTime).replace(/\*$/, String(p.settings.weeklyReviewDay)), null, { tz: p.timezone });
  };
  await applyRitualSchedules();
  await boss.schedule(QUEUES.tick, "*/5 * * * *");
  await boss.schedule(QUEUES.schedules, "*/15 * * * *");
  if (googleConfigured(deps.google)) await boss.schedule(QUEUES.calendar, "*/10 * * * *");

  await boss.work(QUEUES.tick, async () => {
    const decider = createDecider(
      { db: deps.db, client: deps.client, dailyBudgetUsd: deps.env.DAILY_LLM_BUDGET_USD },
      { naceApiKey: await naceKey(deps), onError: (d, err) => log.warn({ decider: d, err: String(err) }, "decider failed") },
    );
    const report = await observerTick({
      db: deps.db,
      client: deps.client,
      dailyBudgetUsd: deps.env.DAILY_LLM_BUDGET_USD,
      proactiveBudgetUsd: deps.env.PROACTIVE_DAILY_BUDGET_USD,
      decider,
      notify: deps.notifier,
      log: (msg, data) => log.warn(data, msg),
    });
    if (report.due || report.sent.length) log.info(report, "observer tick");
    if (report.due) deps.onChange?.();
  });
  await boss.work(QUEUES.morning, async () => log.info({ result: await runRitual(deps, "morning") }, "morning ritual"));
  await boss.work(QUEUES.evening, async () => log.info({ result: await runRitual(deps, "evening") }, "evening ritual"));
  await boss.work(QUEUES.calendar, async () => {
    const n = await syncGoogleCalendar(deps.google, deps.store, deps.db);
    log.debug({ events: n }, "calendar synced");
    deps.onChange?.();
  });
  await boss.work(QUEUES.schedules, applyRitualSchedules);
  await boss.schedule(QUEUES.classify, "*/30 * * * *");
  await boss.schedule(QUEUES.maintenance, "30 3 * * *");
  await boss.work(QUEUES.classify, async () => {
    const n = await classifyUnknown({ db: deps.db, client: deps.client, dailyBudgetUsd: deps.env.DAILY_LLM_BUDGET_USD });
    if (n) log.info({ labelled: n }, "classified new apps/sites");
  });
  if (googleConfigured(deps.google)) await boss.schedule(QUEUES.youtube, "*/30 * * * *");
  await boss.work(QUEUES.youtube, async () => log.info({ added: await syncLearnLater(deps) }, "youtube learn-later sync"));
  await boss.work(QUEUES.weekly, async () => log.info({ result: await runWeeklyReview(deps) }, "weekly review"));
  await boss.work(QUEUES.maintenance, async () => {
    const now = new Date();
    const tz = (await getProfile(deps.db)).timezone;
    await storeDayReview(deps.db, localDate(new Date(now.getTime() - 86_400_000), tz), now);
    log.info({ pruned: await pruneActivity(deps.db, now) }, "maintenance");
  });

  log.info("background jobs started");
  return boss;
}

/** A wake signal (Sleep focus off, "wake" Shortcut) starts the morning brief early, once, between 04:30 and noon. */
export async function onWake(deps: JobDeps, now = new Date()): Promise<string> {
  const tz = (await getProfile(deps.db)).timezone;
  const l = new TZDate(now, tz);
  const minute = l.getHours() * 60 + l.getMinutes();
  if (minute < 4 * 60 + 30 || minute >= 12 * 60) return "outside morning window";
  return runRitual(deps, "morning", now);
}

/** New videos in the user's "Learn Later" YouTube playlist become learning items (max 20 per run). */
export async function syncLearnLater(deps: JobDeps): Promise<number> {
  const ids = await learnLaterVideoIds(deps.google, deps.store);
  if (!ids?.length) return 0;
  const urls = ids.map((id) => `https://www.youtube.com/watch?v=${id}`);
  const known = new Set(
    (await deps.db.select({ url: learningItems.url }).from(learningItems).where(inArray(learningItems.url, urls))).map((r) => r.url),
  );
  let added = 0;
  for (const url of urls.filter((u) => !known.has(u)).slice(0, 20)) {
    await captureLink(
      { db: deps.db, client: deps.client, google: deps.google, store: deps.store, log: deps.log, dailyBudgetUsd: deps.env.DAILY_LLM_BUDGET_USD },
      url,
      { source: "youtube" },
    );
    added++;
  }
  return added;
}

/** Sunday review: summary + accept/change buttons, then each candidate insight and mute suggestion. Once per week. */
export async function runWeeklyReview(deps: JobDeps, now = new Date()): Promise<string> {
  const mode = await currentMode(deps.db, now);
  if (mode?.kind === "paused") return "skipped (paused)";
  const r = await weeklyReview({ db: deps.db, client: deps.client, dailyBudgetUsd: deps.env.DAILY_LLM_BUDGET_USD }, now);
  const key = `ritual:weekly:${r.weekStart}`;
  if (await nudgeSent(deps.db, key)) return "already sent";
  const id = await deps.notifier.send(
    r.text,
    r.priorities.length
      ? [[{ text: "✅ Accept priorities", data: `w:${r.nextWeek}:accept` }, { text: "✏️ Change them", data: `w:${r.nextWeek}:edit` }]]
      : undefined,
  );
  await logNudge(deps.db, { type: "ritual", key, message: r.text, sentAt: now, telegramMessageId: id });
  for (const i of r.insights) {
    await deps.notifier.send(`Pattern I noticed: ${i.text}${i.evidence ? `\n(${i.evidence})` : ""}\nTrue for you?`, [
      [{ text: "👍 That's true", data: `i:${shortId(i.id)}:yes` }, { text: "👎 Not really", data: `i:${shortId(i.id)}:no` }],
    ]);
  }
  for (const m of r.muteSuggestions) {
    await deps.notifier.send(`You mostly skipped "${m.type.replace(/_/g, " ")}" nudges: ${m.reason}`, [
      [{ text: "🔕 Mute them", data: `u:${m.type}:mute` }, { text: "Keep them", data: `u:${m.type}:keep` }],
    ]);
  }
  return r.fallback ? "sent (fallback)" : "sent";
}
