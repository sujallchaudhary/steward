/**
 * The weekly review ("board meeting"): code computes the week, Opus (high effort) reads it, names
 * wins/misses without judgement, proposes 1-3 patterns as *candidate* insights (the user confirms),
 * next week's 3 priorities (the user accepts or edits), and nudge types worth muting.
 */
import {
  type WeekMetrics,
  computeWeekMetrics,
  currentWeekPriorities,
  getProfile,
  listGoals,
  listInsights,
  localDate,
  nextWeekStart,
  proposeInsight,
  renderWeek,
  saveReview,
  saveWeeklyPlan,
  shortId,
  weekStartOf,
} from "@steward/core";
import { z } from "zod";
import { memoryBlock } from "./context.ts";
import { type LlmDeps, structured } from "./llm.ts";
import { ROUTES } from "./models.ts";

const ReviewSchema = z.object({
  message: z.string(),
  wins: z.array(z.string()).max(5),
  misses: z.array(z.string()).max(5),
  insights: z.array(z.object({ text: z.string(), evidence: z.string() })).max(3),
  next_week_priorities: z.array(z.object({ title: z.string(), why: z.string(), goal_id: z.string().nullable() })).max(3),
  mute_suggestions: z.array(z.object({ type: z.string(), reason: z.string() })).max(3),
});

export interface WeeklyReviewResult {
  text: string;
  fallback: boolean;
  reviewId: string;
  weekStart: string;
  nextWeek: string;
  priorities: Array<{ title: string; why?: string; goalId?: string }>;
  insights: Array<{ id: string; text: string; evidence: string | null }>;
  muteSuggestions: Array<{ type: string; reason: string }>;
  metrics: WeekMetrics;
}

/** The week being reviewed: the one containing "12 hours ago" (Sunday evening → this week; Monday morning → last week). */
export function reviewedWeek(now: Date, tz: string, weekStartsOn: 0 | 1): string {
  return weekStartOf(localDate(new Date(now.getTime() - 12 * 3_600_000), tz), weekStartsOn);
}

export async function weeklyReview(deps: LlmDeps, now = (deps.now ?? (() => new Date()))()): Promise<WeeklyReviewResult> {
  const { db } = deps;
  const profile = await getProfile(db);
  const weekStart = reviewedWeek(now, profile.timezone, profile.settings.weekStartsOn);
  const nextWeek = nextWeekStart(weekStart);
  const metrics = await computeWeekMetrics(db, weekStart, now);
  const weekText = renderWeek(metrics);
  const [lastPriorities, confirmed, goals] = await Promise.all([
    currentWeekPriorities(db, new Date(now.getTime() - 12 * 3_600_000)),
    listInsights(db, ["confirmed", "proposed"]),
    listGoals(db, ["active"]),
  ]);

  let out: z.infer<typeof ReviewSchema> | null = null;
  try {
    out = await structured(deps, {
      route: ROUTES.review,
      routeName: "weekly_review",
      system: `You are Steward, the user's chief of staff, running their weekly review. You get the week's data, computed exactly.
- message: the Telegram summary, under 180 words, plain text with "•" bullets: the shape of the week in one line, 2-3 wins, 1-2 honest misses in neutral words, then the proposed priorities for next week. Warm, direct, zero guilt; rest and declared breaks are good.
- insights: at most 3 *patterns* clearly supported by the numbers (e.g. when unplanned leisure peaks, which days plans hold, promises that slip). Each with the evidence in numbers. Don't repeat patterns already known (listed below). If the data is thin, return none.
- next_week_priorities: exactly what to focus on next week (max 3), tied to active goals where possible (goal_id = the id given, else null). Realistic for the week's real capacity.
- mute_suggestions: nudge types the user mostly dismissed or ignored (≥3 sent, mostly not accepted). Only suggest, never decide.
Never invent numbers not in the data.`,
      user: `${await memoryBlock(db, profile)}

${weekText}

Last week's agreed priorities: ${lastPriorities.map((p) => p.title).join("; ") || "none"}
Active goals: ${goals.map((g) => `${shortId(g.id)} ${g.title}`).join("; ") || "none"}
Known patterns (don't repeat): ${confirmed.map((i) => i.text).join("; ") || "none"}`,
      schema: ReviewSchema,
    });
  } catch {
    out = null;
  }

  const goalIds = new Map(goals.map((g) => [shortId(g.id), g.id]));
  const priorities = (out?.next_week_priorities ?? []).map((p) => ({
    title: p.title,
    why: p.why,
    ...(p.goal_id && goalIds.get(p.goal_id.slice(0, 8)) ? { goalId: goalIds.get(p.goal_id.slice(0, 8))! } : {}),
  }));
  const known = new Set(metrics.nudges.map((n) => n.type));
  const muteSuggestions = (out?.mute_suggestions ?? []).filter((m) => known.has(m.type));

  const text =
    out?.message ??
    [
      `Weekly review (simple version: smart replies are paused).`,
      `• Tracked ${Math.round(metrics.totals.tracked / 60)}h, ${Math.round(metrics.totals.productive / 60)}h productive`,
      `• ${metrics.plans.prioritiesDone}/${metrics.plans.priorities} daily priorities done, ${metrics.totals.tasksDone} tasks finished`,
      `• Promises: ${metrics.commitments.keptOnTime} on time, ${metrics.commitments.late} late, ${metrics.commitments.missed.length} missed`,
      `Tell me your 3 priorities for next week and I'll hold you to them.`,
    ].join("\n");

  const contentMd = [
    out?.message ?? text,
    out?.wins.length ? `\n**Wins**\n${out.wins.map((w) => `- ${w}`).join("\n")}` : "",
    out?.misses.length ? `\n**Misses**\n${out.misses.map((w) => `- ${w}`).join("\n")}` : "",
    `\n**Data**\n\`\`\`\n${weekText}\n\`\`\``,
  ].join("\n");

  const review = await saveReview(db, {
    period: "week",
    periodStart: weekStart,
    metrics: metrics as unknown as Record<string, unknown>,
    contentMd,
    proposals: [{ priorities, insights: out?.insights ?? [], muteSuggestions }],
  });
  if (priorities.length) await saveWeeklyPlan(db, nextWeek, { priorities, accepted: false, reviewId: review.id });
  const saved = [];
  for (const i of out?.insights ?? []) saved.push(await proposeInsight(db, { text: i.text, evidence: i.evidence, reviewId: review.id }, now));

  return {
    text,
    fallback: !out,
    reviewId: review.id,
    weekStart,
    nextWeek,
    priorities,
    insights: saved.map((i) => ({ id: i.id, text: i.text, evidence: i.evidence })),
    muteSuggestions,
    metrics,
  };
}
