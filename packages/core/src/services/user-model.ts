/**
 * A synthesised picture of you (Honcho-style user model, but every point is a *hypothesis* the user
 * confirms, with evidence code computed):
 *
 *  - `buildUserModelDigest` turns the last 4 weeks into numbered evidence lines from code-computed
 *    numbers (computeWeekMetrics, plan follow-through, promises, nudge responses, message times,
 *    reply speed) and verbatim quotes from the user's own chat messages. No tool output, web or
 *    feed text ever enters it.
 *  - `saveHypotheses` keeps only hypotheses that cite evidence ids the digest really had (fabricated
 *    ids are dropped), stores the evidence text from code (never the model's), and never re-files a
 *    hypothesis the user rejected (same normalised text + kind, any status).
 *  - Hypotheses are memory proposals (insights, kind pattern, source user_model): confirm/reject,
 *    archive and the Memory page work unchanged. "Add to Manual of Me" is a separate, explicit step.
 */
import { TZDate } from "@date-fns/tz";
import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type InsightEvidence, insights, messages } from "../db/schema.ts";
import { localDate } from "../time.ts";
import { containsSecret } from "./guardrails.ts";
import { type Memory, MemoryError, normaliseMemory, remember, resolveMemoryId } from "./memory.ts";
import { getProfile, updateProfile } from "./profile.ts";
import { type WeekMetrics, computeWeekMetrics, weekStartOf } from "./review.ts";

export const USER_MODEL_SOURCE = "user_model";
export const USER_MODEL_LIMITS = { hypotheses: 5, quotes: 20, quoteChars: 240, text: 220, weeks: 4 } as const;
const MANUAL_HEADING = "## Patterns you confirmed";
const MANUAL_MAX = 12_000;

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const hm = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h${String(Math.round(m % 60)).padStart(2, "0")}` : `${Math.round(m)}m`);
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "-");
const WEEKDAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
const WD_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const partOfDay = (hour: number) => (hour >= 5 && hour < 12 ? "morning" : hour >= 12 && hour < 17 ? "afternoon" : hour >= 17 && hour < 22 ? "evening" : "night");
const PARTS = ["morning", "afternoon", "evening", "night"] as const;
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export interface UserModelDigest {
  /** Evidence by id: exactly what the model may cite. */
  evidence: Map<string, InsightEvidence>;
  /** The digest text sent to the model (metrics lines, then quotes). */
  metricsText: string;
  quotesText: string;
  /** Enough data to say anything (code gate). */
  enough: boolean;
  weekStart: string;
}

/** First-person, substantive chat messages: the only text that may be quoted. */
const QUOTABLE = /\b(i|i'm|im|i've|ive|i'd|my|me|myself)\b/i;

export async function buildUserModelDigest(db: DB, now: Date): Promise<UserModelDigest> {
  const profile = await getProfile(db);
  const tz = profile.timezone;
  const weekStart = weekStartOf(localDate(now, tz), profile.settings.weekStartsOn);
  const weekStarts = Array.from({ length: USER_MODEL_LIMITS.weeks }, (_, i) => addDays(weekStart, -7 * (USER_MODEL_LIMITS.weeks - 1 - i)));
  const weeks: WeekMetrics[] = [];
  for (const ws of weekStarts) weeks.push(await computeWeekMetrics(db, ws, now));

  const evidence = new Map<string, InsightEvidence>();
  const metric = (id: string, text: string) => evidence.set(id, { id, kind: "metric", text });

  // Per week.
  for (const w of weeks) {
    const hasData = w.totals.tracked > 0 || w.plans.priorities > 0 || w.totals.tasksDone > 0 || w.commitments.keptOnTime + w.commitments.late + w.commitments.missed.length > 0;
    if (!hasData) continue;
    metric(
      `week-${w.weekStart}`,
      `Week of ${w.weekStart}: ${w.plans.prioritiesDone} of ${w.plans.priorities} daily priorities done over ${w.plans.daysPlanned} planned days; ${w.totals.tasksDone} tasks done; tracked ${hm(w.totals.tracked)} (${hm(w.totals.productive)} productive, ${hm(w.totals.unplannedLeisure)} unplanned leisure); promises ${w.commitments.keptOnTime} on time, ${w.commitments.late} late, ${w.commitments.missed.length} missed${w.avgEnergy !== null ? `; avg evening energy ${w.avgEnergy}` : ""}`,
    );
  }

  // Per weekday, across the weeks (plan follow-through, tasks, productive time, drift, energy).
  const byWd = new Map<number, { days: number; planned: number; done: number; tasks: number; productive: number; unplanned: number; energy: number[] }>();
  for (const d of weeks.flatMap((w) => w.days)) {
    const wd = new Date(`${d.day}T12:00:00Z`).getUTCDay();
    const r = byWd.get(wd) ?? { days: 0, planned: 0, done: 0, tasks: 0, productive: 0, unplanned: 0, energy: [] };
    if (d.plannedPriorities === 0 && d.trackedMinutes === 0 && d.tasksDone === 0 && d.energy === null) continue;
    r.days++;
    r.planned += d.plannedPriorities;
    r.done += d.prioritiesDone;
    r.tasks += d.tasksDone;
    r.productive += d.productive;
    r.unplanned += d.unplannedLeisure;
    if (d.energy !== null) r.energy.push(d.energy);
    byWd.set(wd, r);
  }
  for (const [wd, r] of [...byWd.entries()].sort((a, b) => a[0] - b[0])) {
    const avg = (x: number) => x / r.days;
    metric(
      `day-${WD_KEYS[wd]}`,
      `${WEEKDAYS[wd]} (${r.days} with data): ${r.done} of ${r.planned} priorities done (${pct(r.done, r.planned)}); ${avg(r.tasks).toFixed(1)} tasks done a day; ${hm(avg(r.productive))} productive and ${hm(avg(r.unplanned))} unplanned leisure a day${r.energy.length ? `; evening energy ${(r.energy.reduce((a, e) => a + e, 0) / r.energy.length).toFixed(1)}` : ""}`,
    );
  }

  // When drift happens.
  const leisure = new Array<number>(24).fill(0);
  for (const w of weeks) w.leisureByHour.forEach((m, h) => (leisure[h]! += m));
  const peaks = leisure.map((v, hour) => ({ v, hour })).filter((x) => x.v >= 30).sort((a, b) => b.v - a.v).slice(0, 3);
  if (peaks.length) metric("drift-hours", `Unplanned leisure over ${weeks.length} weeks peaks at ${peaks.map((p) => `${String(p.hour).padStart(2, "0")}:00 (${hm(p.v)})`).join(", ")}`);

  // Promises.
  const kept = weeks.reduce((a, w) => a + w.commitments.keptOnTime, 0);
  const late = weeks.reduce((a, w) => a + w.commitments.late, 0);
  const missed = weeks.reduce((a, w) => a + w.commitments.missed.length, 0);
  if (kept + late + missed > 0) metric("promises", `Promises to people due in the last ${weeks.length} weeks: ${kept} kept on time, ${late} late, ${missed} missed`);

  // Nudge responses.
  const nudgeTotals = new Map<string, WeekMetrics["nudges"][number]>();
  for (const n of weeks.flatMap((w) => w.nudges)) {
    const t = nudgeTotals.get(n.type) ?? { type: n.type, sent: 0, accepted: 0, snoozed: 0, dismissed: 0, ignored: 0 };
    t.sent += n.sent;
    t.accepted += n.accepted;
    t.snoozed += n.snoozed;
    t.dismissed += n.dismissed;
    t.ignored += n.ignored;
    nudgeTotals.set(n.type, t);
  }
  for (const n of [...nudgeTotals.values()].filter((n) => n.sent >= 3).sort((a, b) => b.sent - a.sent).slice(0, 6)) {
    metric(`nudge-${n.type}`, `"${n.type.replace(/_/g, " ")}" nudges: ${n.sent} sent, ${n.accepted} acted on, ${n.snoozed} snoozed, ${n.dismissed} dismissed, ${n.ignored} ignored`);
  }

  // Message timing and reply speed (timestamps only).
  const since = new Date(now.getTime() - USER_MODEL_LIMITS.weeks * 7 * 86_400_000);
  const msgs = await db
    .select({ id: messages.id, role: messages.role, source: messages.source, content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .where(gte(messages.createdAt, since))
    .orderBy(asc(messages.createdAt), asc(messages.id));
  const userMsgs = msgs.filter((m) => m.role === "user" && m.createdAt <= now);
  if (userMsgs.length >= 10) {
    const parts = new Map<string, number>();
    let weekend = 0;
    for (const m of userMsgs) {
      const l = new TZDate(m.createdAt, tz);
      parts.set(partOfDay(l.getHours()), (parts.get(partOfDay(l.getHours())) ?? 0) + 1);
      if (l.getDay() === 0 || l.getDay() === 6) weekend++;
    }
    metric(
      "msg-times",
      `Your ${userMsgs.length} messages to Steward in ${weeks.length} weeks: ${PARTS.map((p) => `${p} ${parts.get(p) ?? 0}`).join(", ")}; ${weekend} on weekends`,
    );
  }
  const replies = new Map<string, number[]>();
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.role !== "assistant" || m.source !== "proactive") continue;
    const next = msgs.slice(i + 1).find((x) => x.role === "user");
    if (!next) continue;
    const mins = (next.createdAt.getTime() - m.createdAt.getTime()) / 60_000;
    if (mins < 0 || mins > 6 * 60) continue;
    const part = partOfDay(new TZDate(m.createdAt, tz).getHours());
    replies.set(part, [...(replies.get(part) ?? []), mins]);
  }
  const replyParts = PARTS.filter((p) => (replies.get(p)?.length ?? 0) >= 3);
  if (replyParts.length) {
    metric(
      "reply-speed",
      `Median time to answer Steward's own messages (answered within 6 h): ${replyParts.map((p) => `${p} ${hm(median(replies.get(p)!))} (${replies.get(p)!.length})`).join(", ")}`,
    );
  }

  // Verbatim quotes: the user's own recent chat messages (first person), newest first.
  const quoteSince = now.getTime() - 14 * 86_400_000;
  const quotes = userMsgs
    .filter((m) => m.source === "chat" && m.createdAt.getTime() >= quoteSince && m.content.length >= 20 && !m.content.startsWith("/") && QUOTABLE.test(m.content))
    .slice(-USER_MODEL_LIMITS.quotes)
    .reverse();
  quotes.forEach((m, i) => {
    const id = `q${i + 1}`;
    const text = m.content.replace(/\s+/g, " ").trim();
    evidence.set(id, { id, kind: "quote", text: text.length > USER_MODEL_LIMITS.quoteChars ? `${text.slice(0, USER_MODEL_LIMITS.quoteChars - 1)}…` : text, messageId: Number(m.id) });
  });

  const metrics = [...evidence.values()].filter((e) => e.kind === "metric");
  const metricsText = metrics.map((e) => `[${e.id}] ${e.text}`).join("\n");
  const quotesText = [...evidence.values()]
    .filter((e) => e.kind === "quote")
    .map((e) => `[${e.id}] (${localDate(msgs.find((m) => Number(m.id) === e.messageId)!.createdAt, tz)}) ${e.text}`)
    .join("\n");
  const dataDays = weeks.flatMap((w) => w.days).filter((d) => d.trackedMinutes > 0 || d.plannedPriorities > 0 || d.tasksDone > 0).length;
  return { evidence, metricsText, quotesText, enough: dataDays >= 7 || (dataDays >= 3 && userMsgs.length >= 20), weekStart };
}

export interface HypothesisInput {
  text: string;
  evidence_ids: string[];
}

export interface SaveHypothesesResult {
  saved: Memory[];
  dropped: Array<{ text: string; reason: "no_valid_evidence" | "repeat" | "invalid" }>;
}

/** Every pattern ever filed (any status, incl. rejected and retired): what must never be re-proposed. */
export async function knownPatterns(db: DB): Promise<Memory[]> {
  return db.select().from(insights).where(eq(insights.kind, "pattern")).orderBy(desc(insights.createdAt));
}

/**
 * Validate and file hypotheses as memory proposals. Evidence ids must exist in the digest
 * (fabricated ones are dropped; a hypothesis left with none is dropped), evidence text comes from
 * code, and a hypothesis matching any earlier pattern (rejected ones too) is not filed again.
 */
export async function saveHypotheses(db: DB, hyps: HypothesisInput[], evidence: Map<string, InsightEvidence>, now: Date): Promise<SaveHypothesesResult> {
  const known = new Set((await knownPatterns(db)).map((m) => normaliseMemory(m.text)));
  const out: SaveHypothesesResult = { saved: [], dropped: [] };
  for (const h of hyps) {
    if (out.saved.length >= USER_MODEL_LIMITS.hypotheses) break;
    const text = h.text.trim().replace(/\s+/g, " ");
    if (text.length < 8 || text.length > USER_MODEL_LIMITS.text || containsSecret(text)) {
      out.dropped.push({ text, reason: "invalid" });
      continue;
    }
    const items = [...new Set(h.evidence_ids.map((id) => id.trim()))].map((id) => evidence.get(id)).filter((e): e is InsightEvidence => Boolean(e));
    if (!items.length) {
      out.dropped.push({ text, reason: "no_valid_evidence" });
      continue;
    }
    const key = normaliseMemory(text);
    if (known.has(key)) {
      out.dropped.push({ text, reason: "repeat" });
      continue;
    }
    known.add(key);
    const quote = items.find((e) => e.kind === "quote");
    try {
      const r = await remember(
        db,
        {
          text,
          kind: "pattern",
          source: USER_MODEL_SOURCE,
          quote: quote?.text ?? null,
          sourceMessageIds: items.map((e) => e.messageId).filter((x): x is number => typeof x === "number"),
          evidence: items.map((e) => (e.kind === "quote" ? `“${e.text}”` : e.text)).join(" · "),
          evidenceItems: items,
        },
        now,
      );
      out.saved.push(r.memory);
    } catch (err) {
      if (!(err instanceof MemoryError)) throw err;
      out.dropped.push({ text, reason: "invalid" });
    }
  }
  return out;
}

/** Whether a confirmed pattern is already in the Manual of Me. */
export const inManual = (manualMd: string, text: string) => normaliseMemory(manualMd).includes(normaliseMemory(text));

/**
 * "Add to Manual of Me": append a confirmed pattern under its own heading. Never automatic: only on
 * the user's button press or their words in chat.
 */
export async function addPatternToManual(db: DB, idOrPrefix: string): Promise<{ added: boolean; manualMd: string; text: string }> {
  const id = await resolveMemoryId(db, idOrPrefix);
  const [m] = await db.select().from(insights).where(eq(insights.id, id));
  if (!m || m.status !== "confirmed") throw new MemoryError("Only a confirmed pattern can go in the Manual of Me (confirm it first).");
  const manual = (await getProfile(db)).manualMd;
  if (inManual(manual, m.text)) return { added: false, manualMd: manual, text: m.text };
  const line = `- ${m.text}`;
  const next = manual.includes(MANUAL_HEADING) ? manual.replace(MANUAL_HEADING, `${MANUAL_HEADING}\n${line}`) : `${manual.trimEnd()}${manual.trim() ? "\n\n" : ""}${MANUAL_HEADING}\n${line}`;
  if (next.length > MANUAL_MAX) throw new MemoryError("The Manual of Me is full (12,000 characters); condense it first.");
  await updateProfile(db, { manualMd: next });
  return { added: true, manualMd: next, text: m.text };
}

export interface PictureOfYou {
  proposed: Array<Memory & { inManual: boolean }>;
  confirmed: Array<Memory & { inManual: boolean }>;
  past: Array<Memory & { inManual: boolean }>;
}

/** Picture-of-you hypotheses for the dashboard: waiting, confirmed, and past (rejected/retired). */
export async function pictureOfYou(db: DB, limit = 30): Promise<PictureOfYou> {
  const [rows, profile] = await Promise.all([
    db
      .select()
      .from(insights)
      .where(and(eq(insights.source, USER_MODEL_SOURCE), inArray(insights.status, ["proposed", "confirmed", "rejected", "expired"])))
      .orderBy(desc(insights.createdAt))
      .limit(200),
    getProfile(db),
  ]);
  const tag = (m: Memory) => ({ ...m, inManual: m.status === "confirmed" && inManual(profile.manualMd, m.text) });
  return {
    proposed: rows.filter((m) => m.status === "proposed").map(tag),
    confirmed: rows.filter((m) => m.status === "confirmed").map(tag),
    past: rows.filter((m) => m.status === "rejected" || m.status === "expired").slice(0, limit).map(tag),
  };
}
