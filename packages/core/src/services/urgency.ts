/**
 * Task urgency score, loosely modelled on Taskwarrior's urgency coefficients.
 * Deterministic and explainable — the LLM ranks with judgment on top of this, not instead of it.
 */
import type { tasks } from "../db/schema.ts";

type Task = typeof tasks.$inferSelect;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export function urgency(task: Task, now: Date, today: string): number {
  if (task.status === "done" || task.status === "dropped") return -Infinity;
  if (task.snoozedUntil && task.snoozedUntil > now) return -Infinity;

  let score = 0;
  score += ({ [-1]: -2, 0: 0, 1: 4, 2: 8 } as Record<number, number>)[task.priority] ?? 0;

  if (task.dueAt) {
    const until = task.dueAt.getTime() - now.getTime();
    if (until < 0) score += 12;
    else if (until < DAY) score += 9;
    else if (until < 3 * DAY) score += 6;
    else if (until < 7 * DAY) score += 3;
    else score += 1;
  }
  if (task.scheduledFor && task.scheduledFor <= today) score += 5;
  if (task.kind === "commitment") score += 3;
  if (task.status === "next") score += 2;
  if (task.status === "waiting") score -= 5;
  if (task.goalId) score += 1;

  const ageDays = (now.getTime() - task.createdAt.getTime()) / DAY;
  score += Math.min(ageDays / 7, 2);
  return Math.round(score * 10) / 10;
}
