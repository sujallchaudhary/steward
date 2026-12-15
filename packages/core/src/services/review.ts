/**
 * Weekly review data: everything is computed in code from what Steward already knows. The LLM only
 * reads the result, spots patterns and writes. Also: insights (proposed → confirmed), next week's
 * priorities, and daily review rows.
 */
import { TZDate } from "@date-fns/tz";
import { and, asc, desc, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import {
  type WeeklyPriority,
  activityBlocks,
  checkIns,
  goals,
  insights,
  learningItems,
  learningTracks,
  matters,
  modes,
  nudges,
  reviews,
  tasks,
  weeklyPlans,
} from "../db/schema.ts";
import { CATEGORIES, categoryKind, isCategory } from "../planning/categories.ts";
import { localDate, localToDate } from "../time.ts";
import { activitySummary, inRestMode } from "./activity.ts";
import { latestPlan } from "./plans.ts";
import { getProfile } from "./profile.ts";
import { completionsBetween } from "./tasks.ts";

// ---------- Week boundaries ----------
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Local date of the first day of the week containing `day`. */
export function weekStartOf(day: string, weekStartsOn: 0 | 1): string {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  return addDays(day, -((dow - weekStartsOn + 7) % 7));
}
export const weekDays = (weekStart: string) => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
export const nextWeekStart = (weekStart: string) => addDays(weekStart, 7);

// ---------- Metrics ----------
export interface WeekMetrics {
  weekStart: string;
  days: Array<{
    day: string;
    trackedMinutes: number;
    coverage: number;
    productive: number;
    neutral: number;
    leisure: number;
    unplannedLeisure: number;
    plannedPriorities: number;
    prioritiesDone: number;
    tasksDone: number;
    energy: number | null;
  }>;
  byCategory: Array<{ category: string; label: string; minutes: number }>;
  totals: { tracked: number; productive: number; leisure: number; unplannedLeisure: number; intentionalLeisure: number; tasksDone: number };
  plans: { daysPlanned: number; priorities: number; prioritiesDone: number };
  commitments: { keptOnTime: number; late: number; missed: Array<{ title: string; person: string | null }> };
  goals: Array<{
    id: string;
    title: string;
    weeklyTargetMin: number | null;
    focusMinutes: number;
    tasksDone: number;
    learningDone: number;
    lastTouchedAt: Date | null;
  }>;
  learning: {
    finished: Array<{ title: string; takeaway: string | null; track: string | null }>;
    learningMinutes: number;
    tracks: Array<{ title: string; milestonesDone: number; milestones: number }>;
  };
  nudges: Array<{ type: string; sent: number; accepted: number; snoozed: number; dismissed: number; ignored: number }>;
  /** Unplanned leisure minutes per local hour (0-23), summed over the week: where drift happens. */
  leisureByHour: number[];
  driftCheckIns: number;
  avgEnergy: number | null;
}

const minuteOfDayLocal = (d: Date, tz: string) => {
  const l = new TZDate(d, tz);
  return l.getHours() * 60 + l.getMinutes();
};

export async function computeWeekMetrics(db: DB, weekStart: string, now: Date): Promise<WeekMetrics> {
  const profile = await getProfile(db);
  const tz = profile.timezone;
  const today = localDate(now, tz);
  const days = weekDays(weekStart).filter((d) => d <= today);
  const from = localToDate(weekStart, "00:00", tz);
  const to = localToDate(nextWeekStart(weekStart), "00:00", tz);

  const [completions, blocks, modeRows, checkinRows, goalRows, nudgeRows, driftRows, learnedRows, trackRows, commitmentRows] = await Promise.all([
    completionsBetween(db, from, to),
    db.select().from(activityBlocks).where(and(gte(activityBlocks.start, from), lt(activityBlocks.start, to))),
    db.select().from(modes).where(and(gte(modes.startedAt, new Date(from.getTime() - 86_400_000)), lt(modes.startedAt, to))),
    db.select().from(checkIns).where(and(gte(checkIns.date, weekStart), lt(checkIns.date, nextWeekStart(weekStart)))),
    db.select().from(goals).where(eq(goals.status, "active")),
    db.select().from(nudges).where(and(gte(nudges.sentAt, from), lt(nudges.sentAt, to))),
    db.select({ id: matters.id }).from(matters).where(and(eq(matters.type, "drift"), gte(matters.createdAt, from), lt(matters.createdAt, to))),
    db.select().from(learningItems).where(and(eq(learningItems.status, "done"), gte(learningItems.finishedAt, from), lt(learningItems.finishedAt, to))),
    db.select().from(learningTracks).where(eq(learningTracks.status, "active")),
    db.select().from(tasks).where(and(eq(tasks.kind, "commitment"), isNotNull(tasks.dueAt), gte(tasks.dueAt, from), lt(tasks.dueAt, to))),
  ]);

  // Per-day rows.
  const dayRows: WeekMetrics["days"] = [];
  for (const day of days) {
    const s = await activitySummary(db, { day, tz, now, wake: profile.settings.wakeTime, sleep: profile.settings.sleepTime });
    const kind = (k: string) => s.byCategory.filter((c) => c.kind === k).reduce((a, c) => a + c.minutes, 0);
    const plan = await latestPlan(db, day);
    const doneToday = completions.filter((c) => localDate(c.completedAt, tz) === day);
    const pri = plan?.priorities ?? [];
    const priDone = pri.filter((p) => doneToday.some((c) => (p.taskId && c.taskId === p.taskId) || c.title === p.title)).length;
    const evening = checkinRows.filter((c) => c.date === day && c.energy !== null).at(-1);
    dayRows.push({
      day,
      trackedMinutes: s.trackedMinutes,
      coverage: Math.round(s.coverage * 100) / 100,
      productive: kind("productive"),
      neutral: kind("neutral"),
      leisure: kind("leisure"),
      unplannedLeisure: s.unplannedLeisureMinutes,
      plannedPriorities: pri.length,
      prioritiesDone: priDone,
      tasksDone: doneToday.length,
      energy: evening?.energy ?? null,
    });
  }

  // Categories + unplanned leisure by hour.
  const catSecs = new Map<string, number>();
  const leisureByHour = new Array<number>(24).fill(0);
  for (const b of blocks) {
    const cat = b.category ?? "other";
    catSecs.set(cat, (catSecs.get(cat) ?? 0) + b.seconds);
    if (categoryKind(b.category) === "leisure" && !inRestMode(b.start, modeRows)) {
      leisureByHour[Math.floor(minuteOfDayLocal(b.start, tz) / 60)]! += b.seconds / 60;
    }
  }

  // Focus minutes per goal (via the session's goal, its task's goal, or its learning item's track goal).
  const taskGoal = new Map<string, string | null>();
  const taskIds = [...new Set(modeRows.map((m) => m.taskId).filter((x): x is string => Boolean(x)))];
  if (taskIds.length) for (const t of await db.select({ id: tasks.id, goalId: tasks.goalId }).from(tasks).where(inArray(tasks.id, taskIds))) taskGoal.set(t.id, t.goalId);
  const itemIds = [...new Set(modeRows.map((m) => m.learningItemId).filter((x): x is string => Boolean(x)))];
  const itemGoal = new Map<string, string | null>();
  if (itemIds.length) {
    const items = await db.select({ id: learningItems.id, trackId: learningItems.trackId }).from(learningItems).where(inArray(learningItems.id, itemIds));
    for (const i of items) itemGoal.set(i.id, trackRows.find((t) => t.id === i.trackId)?.goalId ?? null);
  }
  const focusByGoal = new Map<string, number>();
  for (const m of modeRows) {
    if (m.kind !== "focus" || m.startedAt < from) continue;
    const goalId = m.goalId ?? (m.taskId ? taskGoal.get(m.taskId) : null) ?? (m.learningItemId ? itemGoal.get(m.learningItemId) : null);
    if (!goalId) continue;
    const end = Math.min((m.endedAt ?? m.until ?? now).getTime(), now.getTime(), m.startedAt.getTime() + 4 * 3_600_000);
    focusByGoal.set(goalId, (focusByGoal.get(goalId) ?? 0) + Math.max(0, (end - m.startedAt.getTime()) / 60_000));
  }

  const nudgeTypes = new Map<string, WeekMetrics["nudges"][number]>();
  for (const n of nudgeRows) {
    if (n.type === "ritual") continue;
    const row = nudgeTypes.get(n.type) ?? { type: n.type, sent: 0, accepted: 0, snoozed: 0, dismissed: 0, ignored: 0 };
    row.sent++;
    if (n.response === "accepted") row.accepted++;
    else if (n.response === "snoozed") row.snoozed++;
    else if (n.response === "dismissed") row.dismissed++;
    else row.ignored++;
    nudgeTypes.set(n.type, row);
  }

  const energies = dayRows.map((d) => d.energy).filter((e): e is number => e !== null);
  const totalUnplanned = dayRows.reduce((a, d) => a + d.unplannedLeisure, 0);
  const totalLeisure = dayRows.reduce((a, d) => a + d.leisure, 0);

  return {
    weekStart,
    days: dayRows,
    byCategory: [...catSecs.entries()]
      .map(([category, secs]) => ({ category, label: isCategory(category) ? CATEGORIES[category].label : category, minutes: Math.round(secs / 60) }))
      .sort((a, b) => b.minutes - a.minutes),
    totals: {
      tracked: dayRows.reduce((a, d) => a + d.trackedMinutes, 0),
      productive: dayRows.reduce((a, d) => a + d.productive, 0),
      leisure: totalLeisure,
      unplannedLeisure: totalUnplanned,
      intentionalLeisure: Math.max(0, totalLeisure - totalUnplanned),
      tasksDone: completions.length,
    },
    plans: {
      daysPlanned: dayRows.filter((d) => d.plannedPriorities > 0).length,
      priorities: dayRows.reduce((a, d) => a + d.plannedPriorities, 0),
      prioritiesDone: dayRows.reduce((a, d) => a + d.prioritiesDone, 0),
    },
    commitments: {
      keptOnTime: commitmentRows.filter((t) => t.completedAt && t.dueAt && t.completedAt <= t.dueAt).length,
      late: commitmentRows.filter((t) => t.completedAt && t.dueAt && t.completedAt > t.dueAt).length,
      missed: commitmentRows
        .filter((t) => !t.completedAt && t.status !== "dropped" && t.dueAt! < now)
        .map((t) => ({ title: t.title, person: t.person })),
    },
    goals: goalRows.map((g) => ({
      id: g.id,
      title: g.title,
      weeklyTargetMin: g.weeklyTargetMin,
      focusMinutes: Math.round(focusByGoal.get(g.id) ?? 0),
      tasksDone: completions.filter((c) => c.goalId === g.id).length,
      learningDone: learnedRows.filter((i) => trackRows.find((t) => t.id === i.trackId)?.goalId === g.id).length,
      lastTouchedAt: g.lastTouchedAt,
    })),
    learning: {
      finished: learnedRows.map((i) => ({ title: i.title, takeaway: i.takeaway, track: trackRows.find((t) => t.id === i.trackId)?.title ?? null })),
      learningMinutes: Math.round((catSecs.get("learning") ?? 0) / 60),
      tracks: trackRows.map((t) => ({ title: t.title, milestonesDone: t.roadmap.filter((m) => m.done).length, milestones: t.roadmap.length })),
    },
    nudges: [...nudgeTypes.values()].sort((a, b) => b.sent - a.sent),
    leisureByHour: leisureByHour.map((m) => Math.round(m)),
    driftCheckIns: driftRows.length,
    avgEnergy: energies.length ? Math.round((energies.reduce((a, e) => a + e, 0) / energies.length) * 10) / 10 : null,
  };
}

const h = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}` : `${m}m`);

/** Compact text of the week for the LLM (and the review archive). */
export function renderWeek(m: WeekMetrics): string {
  const lines: string[] = [`Week starting ${m.weekStart}`];
  lines.push(
    `Tracked ${h(m.totals.tracked)} · productive ${h(m.totals.productive)} · leisure ${h(m.totals.leisure)} (${h(m.totals.intentionalLeisure)} in declared breaks, ${h(m.totals.unplannedLeisure)} unplanned) · tasks done ${m.totals.tasksDone}`,
  );
  lines.push("Per day (tracked / productive / unplanned leisure / priorities done of planned / energy):");
  for (const d of m.days) {
    lines.push(`• ${d.day}: ${h(d.trackedMinutes)} / ${h(d.productive)} / ${h(d.unplannedLeisure)} / ${d.prioritiesDone} of ${d.plannedPriorities} / ${d.energy ?? "-"}`);
  }
  lines.push(`Top categories: ${m.byCategory.slice(0, 6).map((c) => `${c.label} ${h(c.minutes)}`).join(", ") || "none"}`);
  lines.push(`Plans: ${m.plans.daysPlanned} days planned, ${m.plans.prioritiesDone}/${m.plans.priorities} priorities done`);
  lines.push(
    `Promises: ${m.commitments.keptOnTime} kept on time, ${m.commitments.late} late, ${m.commitments.missed.length} missed${m.commitments.missed.length ? ` (${m.commitments.missed.map((c) => `${c.title}${c.person ? ` → ${c.person}` : ""}`).join("; ")})` : ""}`,
  );
  lines.push("Goals (focus time vs weekly target · tasks done · learning items done · last touched):");
  for (const g of m.goals) {
    lines.push(
      `• ${g.title}: ${h(g.focusMinutes)}${g.weeklyTargetMin ? ` of ${h(g.weeklyTargetMin)}` : ""} · ${g.tasksDone} tasks · ${g.learningDone} learning · ${g.lastTouchedAt ? g.lastTouchedAt.toISOString().slice(0, 10) : "never"}`,
    );
  }
  lines.push(
    `Learning: ${m.learning.finished.length} finished, ${h(m.learning.learningMinutes)} tracked as learning${m.learning.finished.length ? `: ${m.learning.finished.map((f) => `${f.title}${f.takeaway ? ` ("${f.takeaway}")` : ""}`).join("; ")}` : ""}`,
  );
  if (m.learning.tracks.length) lines.push(`Tracks: ${m.learning.tracks.map((t) => `${t.title} ${t.milestonesDone}/${t.milestones}`).join(", ")}`);
  lines.push(
    `Nudges by type (sent: accepted/snoozed/dismissed/ignored): ${m.nudges.map((n) => `${n.type} ${n.sent}: ${n.accepted}/${n.snoozed}/${n.dismissed}/${n.ignored}`).join(", ") || "none"}`,
  );
  const peak = m.leisureByHour.map((v, hour) => ({ v, hour })).filter((x) => x.v >= 15).sort((a, b) => b.v - a.v).slice(0, 3);
  lines.push(`Unplanned leisure peaks by hour: ${peak.map((p) => `${String(p.hour).padStart(2, "0")}:00 (${h(p.v)})`).join(", ") || "none notable"}`);
  lines.push(`Drift check-ins: ${m.driftCheckIns} · average evening energy: ${m.avgEnergy ?? "no data"}`);
  return lines.join("\n");
}

// ---------- Reviews ----------
export type Review = typeof reviews.$inferSelect;

export async function saveReview(
  db: DB,
  r: { period: "day" | "week"; periodStart: string; metrics: Record<string, unknown>; contentMd?: string; proposals?: unknown[] },
): Promise<Review> {
  const values = { period: r.period, periodStart: r.periodStart, metrics: r.metrics, contentMd: r.contentMd ?? "", proposals: r.proposals ?? [] };
  const [row] = await db
    .insert(reviews)
    .values(values)
    .onConflictDoUpdate({ target: [reviews.period, reviews.periodStart], set: values })
    .returning();
  return row!;
}

export async function listReviews(db: DB, period: "day" | "week", limit = 12): Promise<Review[]> {
  return db.select().from(reviews).where(eq(reviews.period, period)).orderBy(desc(reviews.periodStart)).limit(limit);
}

export async function getReview(db: DB, period: "day" | "week", periodStart: string): Promise<Review | null> {
  const [row] = await db.select().from(reviews).where(and(eq(reviews.period, period), eq(reviews.periodStart, periodStart)));
  return row ?? null;
}

// ---------- Insights ----------
export type Insight = typeof insights.$inferSelect;

export async function proposeInsight(db: DB, i: { text: string; evidence?: string | null; reviewId?: string | null; kind?: Insight["kind"] }, now = new Date()): Promise<Insight> {
  const [row] = await db
    .insert(insights)
    .values({ text: i.text.slice(0, 300), evidence: i.evidence?.slice(0, 500) ?? null, reviewId: i.reviewId ?? null, kind: i.kind ?? "pattern", status: "proposed", source: "weekly_review", validFrom: now })
    .returning();
  return row!;
}

export async function respondInsight(db: DB, id: string, action: "confirm" | "reject" | "retire", now = new Date()): Promise<Insight> {
  const [row] = await db
    .update(insights)
    .set(action === "confirm" ? { status: "confirmed", validFrom: now } : action === "reject" ? { status: "rejected" } : { status: "expired", validTo: now })
    .where(eq(insights.id, id))
    .returning();
  if (!row) throw new Error("insight not found");
  return row;
}

export async function listInsights(db: DB, statuses: Insight["status"][] = ["proposed", "confirmed"]): Promise<Insight[]> {
  return db.select().from(insights).where(inArray(insights.status, statuses)).orderBy(asc(insights.createdAt));
}

// ---------- Weekly priorities ----------
export type WeeklyPlan = typeof weeklyPlans.$inferSelect;

export async function saveWeeklyPlan(
  db: DB,
  weekStart: string,
  p: { priorities: WeeklyPriority[]; accepted: boolean; reviewId?: string | null },
): Promise<WeeklyPlan> {
  const values = { weekStart, priorities: p.priorities.slice(0, 5), accepted: p.accepted, reviewId: p.reviewId ?? null };
  const [row] = await db.insert(weeklyPlans).values(values).onConflictDoUpdate({ target: weeklyPlans.weekStart, set: values }).returning();
  return row!;
}

export async function weeklyPlanFor(db: DB, weekStart: string): Promise<WeeklyPlan | null> {
  const [row] = await db.select().from(weeklyPlans).where(eq(weeklyPlans.weekStart, weekStart));
  return row ?? null;
}

/** Accepted priorities for the week containing `now` (what the morning brief should steer toward). */
export async function currentWeekPriorities(db: DB, now: Date): Promise<WeeklyPriority[]> {
  const p = await getProfile(db);
  const plan = await weeklyPlanFor(db, weekStartOf(localDate(now, p.timezone), p.settings.weekStartsOn));
  return plan?.accepted ? plan.priorities : [];
}

/** Daily review row (deterministic, no LLM): stored nightly for history and the week view. */
export async function storeDayReview(db: DB, day: string, now: Date): Promise<Review> {
  const p = await getProfile(db);
  const ws = weekStartOf(day, p.settings.weekStartsOn);
  const m = await computeWeekMetrics(db, ws, now);
  const row = m.days.find((d) => d.day === day);
  return saveReview(db, { period: "day", periodStart: day, metrics: (row ?? { day }) as unknown as Record<string, unknown> });
}

export async function reviewCount(db: DB): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(reviews);
  return r?.n ?? 0;
}
