/**
 * Background work on pg-boss (Postgres-backed queue; no Redis):
 *   observer-tick     every 5 min — proactive engine (no model call unless something is due); also the
 *                     gated reflective heartbeat (≤ 6 fast-model calls a day, only when something changed)
 *   ritual-morning    user's morning brief time, in their timezone
 *   ritual-evening    user's evening check-out time
 *   calendar-sync     every 10 min when Google is connected
 *   schedules-sync    every 15 min — re-applies ritual times after the user changes them
 *   reminders-fire    every minute — sends due reminders on time (no model call for plain ones)
 *   schedules-due     every minute — claims due schedules (ledger first) and queues their background runs (tasks/engine.ts)
 *   recall-lenses     every 10 min — extra recall cards (cause/contrast/example/application) for new takeaways
 *   routines-learn    every 6 h — credit routine uses; propose ≤1 learned routine (cheap model, background allowance)
 *   user-model        weekly (review day, 04:15) — picture-of-you hypotheses (one call, background allowance)
 *   update-check      every 6 h (and once at start) — asks GitHub for the latest release at most once a day
 */
import {
  BudgetExceededError,
  type ClaudeClient,
  weeklyDigest,
  weeklyReview,
  classifyUnknown,
  type Notifier,
  type RitualResult,
  createDecider,
  type Decider,
  type LlmDeps,
  eveningCheckout,
  morningBrief,
  observerTick,
  heartbeatTick,
  type WebAccess,
} from "@steward/brain";
import { type DB, type Embedder, backfillPeopleFromTasks, currentMode, getProfile, indexMemory, localDate, logNudge, maintainMemory, nudgeSent, pendingMemories, pruneActivity, shortId, storeDayReview } from "@steward/core";
import { dueRecallCards, recallOffersOn, syncRecallCards } from "@steward/core";
import { recallQuestion } from "./buttons.ts";
import { runReminders } from "./reminders.ts";
import { runReminderPrompt } from "@steward/brain";
import { generatePendingLenses, reflectOnMemory } from "@steward/brain";
import { summariseRecentDays } from "@steward/brain";
import { learnRoutines, synthesiseUserModel } from "@steward/brain";
import { offerRoutines } from "./routines.ts";
import { TZDate } from "@date-fns/tz";
import { PgBoss } from "pg-boss";
import type { Logger } from "pino";
import type { Env } from "./env.ts";
import { type GoogleConfig, googleConfigured, syncGoogleCalendar } from "./integrations/google.ts";
import { learnLaterSource, syncLearnLater } from "./learn-later.ts";
import { syncFeeds } from "./integrations/feeds.ts";
import { pruneAppEvents } from "@steward/core";
import type { IntegrationStore } from "./integrations/store.ts";
import { type Alerts, budgetProblem, jobProblem, trackFailures } from "./alerts.ts";

export const QUEUES = {
  tick: "observer-tick",
  morning: "ritual-morning",
  evening: "ritual-evening",
  calendar: "calendar-sync",
  schedules: "schedules-sync",
  classify: "activity-classify",
  youtube: "youtube-sync",
  weekly: "ritual-weekly",
  feeds: "feeds-sync",
  embeddings: "memory-index",
  reflect: "memory-reflect",
  digest: "discovery-digest",
  maintenance: "maintenance",
  reminders: "reminders-fire",
  schedulesDue: "schedules-due",
  lenses: "recall-lenses",
  routines: "routines-learn",
  userModel: "user-model",
  apps: "apps-refresh",
  updates: "update-check",
} as const;

export const cronAt = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return `${m ?? 0} ${h ?? 8} * * *`;
};

export interface Limits {
  dailyBudgetUsd: number;
  proactiveBudgetUsd: number;
}

export interface JobDeps {
  env: Pick<Env, "DATABASE_URL" | "NACE_API_KEY">;
  /** Spending caps, read live (editable in the dashboard). */
  limits: () => Limits;
  db: DB;
  client: ClaudeClient;
  notifier: Notifier;
  store: IntegrationStore;
  google: GoogleConfig;
  log: Logger;
  /** Data changed in the background (live dashboard updates). */
  onChange?: () => void;
  /** Semantic memory embedder (absent = off). */
  embedder?: Embedder;
  /** Budget-checked indexing (ai-models.ts); without it the job indexes directly. */
  semanticIndexer?: { batch(): Promise<number | "budget" | "off"> };
  /** Failure alerts (tell the user once per 24h when a job keeps failing). */
  alerts?: Pick<Alerts, "raise" | "resolve">;
  /** Connected apps (mcp-client.ts): daily tool-list refresh. */
  apps?: { refreshAll(): Promise<{ ok: number; failed: number }> };
  /** Exa search for meeting briefs (observer, people feature), when connected. */
  web?: WebAccess;
  /** Update checks (updates.ts): GitHub's latest release, at most about once a day; never throws. */
  updates?: { maybeCheck(): Promise<unknown> };
  /** Background tasks (tasks/engine.ts): the schedules-due job claims due schedules and queues their runs. */
  tasks?: { tick(): Promise<{ started: number; missed: number; skipped: number }> };
  /** The decision model chosen under Connectors → Models (model-connections.ts); absent = Nace → fast model. */
  decider?: (llm: LlmDeps, onError: (decider: string, err: unknown) => void) => Decider;
}

/**
 * A job handler with failure hygiene: 3 consecutive failures → one alert (then 24h quiet), the next
 * success clears it. Running out of daily budget isn't the job's fault: it raises the budget alert instead.
 */
export function guardedJob(deps: Pick<JobDeps, "alerts" | "limits">, queue: string, handler: () => Promise<unknown>, threshold = 3) {
  return trackFailures(queue, handler, {
    threshold,
    onFailing: async (q, n, err) => void (await deps.alerts?.raise(jobProblem(q, n, err))),
    onRecovered: (q) => deps.alerts?.resolve(`job:${q}`),
    classify: (err) => {
      if (!(err instanceof BudgetExceededError)) return "count";
      void deps.alerts?.raise(budgetProblem(deps.limits().dailyBudgetUsd))?.catch(() => {});
      return "ignore";
    },
  });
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

  const llm = { db: deps.db, client: deps.client, dailyBudgetUsd: deps.limits().dailyBudgetUsd };
  const result: RitualResult = kind === "morning" ? await morningBrief(llm, now) : await eveningCheckout(llm, now);
  const buttons =
    kind === "morning"
      ? [[{ text: "👍 Looks good", data: "r:morning:ok" }, { text: "✏️ Change it", data: "r:morning:edit" }]]
      : undefined;
  const id = await deps.notifier.send(result.text, buttons);
  await logNudge(deps.db, { type: "ritual", key, message: result.text, sentAt: now, telegramMessageId: id });
  if (kind === "evening") {
    await offerMemories(deps, now);
    await offerRoutines(deps, now);
    await offerRecall(deps, now);
  }
  return result.fallback ? "sent (fallback)" : "sent";
}

/**
 * Memory suggestions from the background pass ride along with the evening check-out:
 * at most 3 a day, each asked once, Keep / Not right. No model call.
 */
export async function offerMemories(deps: Pick<JobDeps, "db" | "notifier">, now = new Date(), max = 3): Promise<number> {
  let offered = 0;
  for (const m of await pendingMemories(deps.db)) {
    if (offered >= max) break;
    const key = `memory:${m.id}`;
    if ((m.source !== "reflection" && m.source !== "user_model") || (await nudgeSent(deps.db, key))) continue;
    const ref = shortId(m.id);
    // Picture-of-you hypotheses: the code-computed evidence, plus an explicit "add to Manual of Me".
    const pattern = m.source === "user_model";
    const text = pattern
      ? `🔎 Something I think I've noticed about how you work:\n“${m.text}”${m.evidence ? `\nEvidence: ${m.evidence.slice(0, 300)}` : ""}\nIs that right?`
      : `📝 Should I remember this?\n“${m.text}”${m.quote ? `\n(you said: “${m.quote.slice(0, 160)}”)` : ""}${m.replacesId ? "\nIt would replace something I remember now." : ""}`;
    const id = await deps.notifier.send(
      text,
      pattern
        ? [[{ text: "✅ True", data: `i:${ref}:yes` }, { text: "📘 True, add to Manual", data: `pm:${ref}:manual` }, { text: "✖ Not really", data: `i:${ref}:no` }]]
        : [[{ text: "✅ Keep", data: `i:${ref}:yes` }, { text: "✖ Not right", data: `i:${ref}:no` }]],
    );
    await logNudge(deps.db, { type: "memory", key, message: text, sentAt: now, telegramMessageId: id });
    offered++;
  }
  return offered;
}

/**
 * Spaced recall rides along with the evening check-out too: at most 2 due cards a day (weakest first,
 * within the daily review cap, never two of the same item), each card at most once a day,
 * question + "Show answer". No model call.
 */
export async function offerRecall(deps: Pick<JobDeps, "db" | "notifier">, now = new Date(), max = 2): Promise<number> {
  const day = localDate(now, (await getProfile(deps.db)).timezone);
  const room = max - (await recallOffersOn(deps.db, day));
  if (room <= 0) return 0;
  await syncRecallCards(deps.db, now);
  let offered = 0;
  const items = new Set<string>();
  for (const card of await dueRecallCards(deps.db, now, 20)) {
    if (offered >= room) break;
    const key = `recall:${card.id}:${day}`;
    if (items.has(card.itemId) || (await nudgeSent(deps.db, key))) continue;
    items.add(card.itemId);
    const q = recallQuestion(card);
    const id = await deps.notifier.send(q.text, q.buttons);
    await logNudge(deps.db, { type: "recall", key, message: q.text, sentAt: now, telegramMessageId: id });
    offered++;
  }
  return offered;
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
    await boss.schedule(QUEUES.digest, cronAt(p.settings.digestTime).replace(/\*$/, String(p.settings.digestDay)), null, { tz: p.timezone });
    await boss.schedule(QUEUES.userModel, `15 4 * * ${p.settings.weeklyReviewDay}`, null, { tz: p.timezone });
  };
  await applyRitualSchedules();
  // People: a one-off list from names on promises and follow-ups, only while the list is empty.
  await backfillPeopleFromTasks(deps.db, new Date(), { onlyIfEmpty: true }).catch((err) => log.warn({ err: String(err) }, "people backfill failed"));
  const work = (name: string, handler: () => Promise<unknown>) => boss.work(name, guardedJob(deps, name, handler));
  await boss.schedule(QUEUES.tick, "*/5 * * * *");
  await boss.schedule(QUEUES.schedules, "*/15 * * * *");
  // Always scheduled: connectors can be set up in the dashboard at any time, so each run checks its own settings.
  await boss.schedule(QUEUES.calendar, "*/10 * * * *");

  await work(QUEUES.tick, async () => {
    const llm = { db: deps.db, client: deps.client, dailyBudgetUsd: deps.limits().dailyBudgetUsd };
    const onDeciderError = (d: string, err: unknown) => log.warn({ decider: d, err: String(err) }, "decider failed");
    const decider = deps.decider ? deps.decider(llm, onDeciderError) : createDecider(llm, { naceApiKey: await naceKey(deps), onError: onDeciderError });
    // Reflective heartbeat: $0 gate in code, at most one fast-model call; runs first so a finding
    // goes through observerTick's delivery rules in this same tick. Never blocks the observer.
    const beat = await heartbeatTick({
      db: deps.db,
      client: deps.client,
      dailyBudgetUsd: deps.limits().dailyBudgetUsd,
      proactiveBudgetUsd: deps.limits().proactiveBudgetUsd,
      log: (msg, data) => log.warn(data, msg),
    }).catch((err) => ({ ran: false, reason: `error: ${String(err)}`, outcome: undefined }));
    if (beat.ran || beat.outcome) {
      log.info(beat, "heartbeat");
      deps.onChange?.();
    }
    const report = await observerTick({
      db: deps.db,
      client: deps.client,
      dailyBudgetUsd: deps.limits().dailyBudgetUsd,
      proactiveBudgetUsd: deps.limits().proactiveBudgetUsd,
      decider,
      notify: deps.notifier,
      log: (msg, data) => log.warn(data, msg),
      web: deps.web,
    });
    if (report.due || report.sent.length) log.info(report, "observer tick");
    if (report.due) deps.onChange?.();
  });
  await work(QUEUES.morning, async () => log.info({ result: await runRitual(deps, "morning") }, "morning ritual"));
  await work(QUEUES.evening, async () => log.info({ result: await runRitual(deps, "evening") }, "evening ritual"));
  await work(QUEUES.calendar, async () => {
    if (!googleConfigured(deps.google) || (await deps.store.get("google"))?.status !== "connected") return;
    const n = await syncGoogleCalendar(deps.google, deps.store, deps.db);
    log.debug({ events: n }, "calendar synced");
    deps.onChange?.();
  });
  await work(QUEUES.schedules, applyRitualSchedules);
  await boss.schedule(QUEUES.classify, "*/30 * * * *");
  await boss.schedule(QUEUES.maintenance, "30 3 * * *");
  await work(QUEUES.classify, async () => {
    const n = await classifyUnknown({ db: deps.db, client: deps.client, dailyBudgetUsd: deps.limits().dailyBudgetUsd });
    if (n) log.info({ labelled: n }, "classified new apps/sites");
  });
  await boss.schedule(QUEUES.youtube, "*/30 * * * *");
  await work(QUEUES.youtube, async () => {
    if (!(await learnLaterSource(deps.google, deps.store))) return; // neither a playlist link nor a signed-in account
    const added = await syncLearnLater({ ...deps, dailyBudgetUsd: deps.limits().dailyBudgetUsd });
    log.info({ added }, "youtube learn-later sync");
    if (added) deps.onChange?.();
  });
  await work(QUEUES.weekly, async () => log.info({ result: await runWeeklyReview(deps) }, "weekly review"));
  await boss.schedule(QUEUES.embeddings, "*/10 * * * *");
  await work(QUEUES.embeddings, async () => {
    const embedder = deps.embedder; // read live: semantic memory can be switched on in the dashboard
    if (!embedder) return;
    // The indexer checks the background allowance and daily cap before each batch.
    const n = deps.semanticIndexer ? await deps.semanticIndexer.batch() : await indexMemory(deps.db, embedder);
    if (typeof n === "number" && n) log.info({ indexed: n, model: embedder.model }, "semantic memory indexed");
  });
  await boss.schedule(QUEUES.reflect, "41 */3 * * *");
  await work(QUEUES.reflect, async () => {
    const { dailyBudgetUsd, proactiveBudgetUsd } = deps.limits();
    const r = await reflectOnMemory({ db: deps.db, client: deps.client, dailyBudgetUsd, proactiveBudgetUsd });
    if (r.read) log.info(r, "memory reflection");
    if (r.proposed) deps.onChange?.();
  });
  await boss.schedule(QUEUES.feeds, "17 */3 * * *");
  await work(QUEUES.feeds, async () => {
    const r = await syncFeeds(deps.db);
    if (r.added || r.failed) log.info(r, "feeds synced");
  });
  await boss.schedule(QUEUES.lenses, "*/10 * * * *");
  await work(QUEUES.lenses, async () => {
    // Off the hot path: the main card exists as soon as the takeaway is saved; lens cards follow here.
    const r = await generatePendingLenses({ db: deps.db, llm: { db: deps.db, client: deps.client, dailyBudgetUsd: deps.limits().dailyBudgetUsd } }, new Date());
    if (r.items) log.info(r, "recall lens cards");
    if (r.cards) deps.onChange?.();
  });
  await work(QUEUES.digest, async () => log.info({ result: await runDigest(deps) }, "discovery digest"));
  await work(QUEUES.maintenance, async () => {
    const now = new Date();
    const tz = (await getProfile(deps.db)).timezone;
    await storeDayReview(deps.db, localDate(new Date(now.getTime() - 86_400_000), tz), now);
    // Day summaries (decisions, commitments, open loops) from chat text only; a failure never blocks the rest.
    const days = await summariseRecentDays({ db: deps.db, client: deps.client, ...deps.limits() }, now).catch((err) => {
      log.warn({ err: String(err) }, "day summaries failed");
      return [];
    });
    if (days.some((d) => d.saved)) deps.onChange?.();
    log.info({ pruned: await pruneActivity(deps.db, now), memory: await maintainMemory(deps.db, now) }, "maintenance");
  });

  // Learned routines and the picture of you (proposals only; the user confirms).
  await boss.schedule(QUEUES.routines, "23 */6 * * *");
  await work(QUEUES.routines, async () => {
    const r = await learnRoutines({ db: deps.db, client: deps.client, ...deps.limits() });
    if (r.candidates || r.uses.counted) log.info(r, "routines");
    if (r.proposed || r.uses.counted) deps.onChange?.();
  });
  await work(QUEUES.userModel, async () => {
    const r = await synthesiseUserModel({ db: deps.db, client: deps.client, ...deps.limits() });
    log.info(r, "picture of you");
    if (r.proposed) deps.onChange?.();
  });

  // Connected apps: refresh tool lists once a day (never per chat request: keeps the tool list cache-stable),
  // and drop delivered app events past their dedupe window.
  await boss.schedule(QUEUES.apps, "23 4 * * *");
  await work(QUEUES.apps, async () => {
    const pruned = await pruneAppEvents(deps.db, new Date());
    if (!deps.apps) return;
    const r = await deps.apps.refreshAll();
    if (r.ok || r.failed || pruned) log.info({ ...r, prunedEvents: pruned }, "connected apps refreshed");
    if (r.ok || r.failed) deps.onChange?.();
  });

  await boss.schedule(QUEUES.reminders, "* * * * *");
  await work(QUEUES.reminders, async () => {
    const r = await runReminders({
      db: deps.db,
      notifier: deps.notifier,
      log,
      onChange: deps.onChange,
      prompt: (rem, at) => {
        const { dailyBudgetUsd, proactiveBudgetUsd } = deps.limits();
        return runReminderPrompt({ db: deps.db, client: deps.client, dailyBudgetUsd, proactiveBudgetUsd }, rem.text, at);
      },
    });
    if (r.sent || r.silent || r.failed || r.missed || r.unknown) log.info(r, "reminders");
  });

  // Schedules: claim what's due (next_run_at moves on before anything runs), then the engine runs it
  // in the background (queue, concurrency 2, budget reserved first). Runs themselves aren't pg-boss jobs.
  await boss.schedule(QUEUES.schedulesDue, "* * * * *");
  await work(QUEUES.schedulesDue, async () => {
    if (!deps.tasks) return;
    const r = await deps.tasks.tick();
    if (r.started || r.missed || r.skipped) log.info(r, "schedules due");
  });

  // "Update available": the job wakes every 6 h and checks only when the last check is ~a day old,
  // so a fresh install learns about releases soon after starting. Offline or rate-limited is recorded, not thrown.
  await boss.schedule(QUEUES.updates, "11 */6 * * *");
  await work(QUEUES.updates, async () => {
    if (!deps.updates) return;
    const r = await deps.updates.maybeCheck();
    if (r === "checked") deps.onChange?.();
  });
  if (deps.updates) await boss.send(QUEUES.updates, {}, { startAfter: 60 });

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

/** Sunday review: summary + accept/change buttons, then each candidate insight and mute suggestion. Once per week. */
export async function runWeeklyReview(deps: JobDeps, now = new Date()): Promise<string> {
  const mode = await currentMode(deps.db, now);
  if (mode?.kind === "paused") return "skipped (paused)";
  const r = await weeklyReview({ db: deps.db, client: deps.client, dailyBudgetUsd: deps.limits().dailyBudgetUsd }, now);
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

/** Weekly discovery digest: fresh feeds → ≤4 track picks + 1 serendipity → one-tap accept buttons. */
export async function runDigest(deps: JobDeps, now = new Date()): Promise<string> {
  const mode = await currentMode(deps.db, now);
  if (mode?.kind === "paused") return "skipped (paused)";
  await syncFeeds(deps.db, now);
  const { items, considered } = await weeklyDigest({ db: deps.db, client: deps.client, dailyBudgetUsd: deps.limits().dailyBudgetUsd }, now);
  if (!items.length) return considered ? `nothing worth it out of ${considered}` : "no new items (add sources on the Learning page)";
  const lines = items.map((i, n) => `${n + 1}. ${i.title}${i.estMin ? ` (${i.estMin}m)` : ""}\n   ${i.reason ?? ""}${i.url ? `\n   ${i.url}` : ""}`);
  await deps.notifier.send(`📬 This week's picks (${items.length} of ${considered} new items):\n\n${lines.join("\n\n")}`, [
    items.map((i, n) => ({ text: `✅ ${n + 1}`, data: `l:${shortId(i.id)}:ok` })),
  ]);
  return `sent ${items.length}`;
}
