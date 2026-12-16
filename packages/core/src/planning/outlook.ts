/**
 * The scheduling horizon, pure (no DB, no clock): a tentative week built by running the day scheduler
 * once per later day, deadline risk over a multi-day clock, and the morning brief's overcommitment line.
 *
 *  - Outlook: work that isn't committed today goes into the next day it fits, earliest deadline first.
 *    Each day is `buildDaySchedule` on that day's free time (calendar, pins, lunch, waking hours), so a
 *    tentative day reads exactly like today's timetable. Nothing here is written to a calendar.
 *  - Risk: remaining work per deadline vs. free capacity before it, packed earliest-deadline-first by
 *    `deadlineFeasibility` on a clock of minutes since local midnight today (day i starts at i × 1440).
 */
import type { Energy } from "../db/schema.ts";
import { type DeadlineJob, type PinnedItem, type ScheduleBlock, type ScheduleItem, buildDaySchedule, deadlineFeasibility } from "./schedule.ts";
import { type DayRange, type Span, minuteToHHmm } from "./slots.ts";

export const MINUTES_PER_CLOCK_DAY = 24 * 60;

// ---------- Outlook ----------

/** A piece of work the outlook may place on a later day. */
export interface OutlookWork {
  key: string;
  title: string;
  minutes: number;
  energy: Energy;
  /** Lower goes first (today's leftovers, then earliest deadline). */
  rank: number;
  taskId?: string;
  /** Local date ("YYYY-MM-DD") and minute it's due, if it has a deadline. */
  dueDay?: string;
  dueMinute?: number;
  /** Not before this local date (planned day, or the end of a snooze). */
  availableFrom?: string;
}

export interface OutlookDayInput {
  date: string;
  range: DayRange;
  busy: Span[];
  energyAt: (minute: number) => Energy;
  lunch: { earliest: number; latest: number; minutes: number } | null;
  pins: PinnedItem[];
  /** Minutes kept free after each calendar event (Settings), as on today's timetable. */
  postMeetingBufferMin?: number;
}

export interface OutlookUnscheduled {
  key: string;
  title: string;
  minutes: number;
  reason: string;
  taskId?: string;
}

export interface OutlookDay {
  date: string;
  blocks: ScheduleBlock[];
  /** Work whose deadline is this day and that found no room by then; on the last day, also what never fit. */
  unscheduled: OutlookUnscheduled[];
  freeMinutes: number;
  plannedMinutes: number;
}

export interface OutlookPlan {
  days: OutlookDay[];
  /** Work key → the date it was tentatively placed. */
  placedOn: Record<string, string>;
}

/** "Thu" for "2026-12-17". */
export function weekdayShort(date: string): string {
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(`${date}T12:00:00Z`).getUTCDay()]!;
}

/**
 * Roll work forward day by day. Each day takes, in rank order, everything available by then; the day
 * scheduler decides what fits (deadlines that day are hard limits) and the rest moves to the next day.
 * Work that misses its deadline is still placed later (it still needs doing) and is reported on its
 * deadline day; whatever never fits is reported on the last day.
 */
export function planOutlook(days: OutlookDayInput[], work: OutlookWork[]): OutlookPlan {
  const ordered = [...work].sort((a, b) => a.rank - b.rank || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const remaining = new Map(ordered.map((w) => [w.key, w]));
  const placedOn: Record<string, string> = {};
  const out: OutlookDay[] = [];
  for (const [n, d] of days.entries()) {
    const today = [...remaining.values()].filter((w) => !w.availableFrom || w.availableFrom <= d.date);
    const items: ScheduleItem[] = today.map((w, i) => ({
      key: w.key,
      title: w.title,
      minutes: w.minutes,
      kind: w.dueDay !== undefined && w.dueDay <= d.date ? "due" : "task",
      energy: w.energy,
      rank: i,
      ...(w.taskId && { taskId: w.taskId }),
      ...(w.dueDay === d.date && w.dueMinute !== undefined && { dueMinute: w.dueMinute }),
    }));
    const r = buildDaySchedule({ from: d.range.start, range: d.range, busy: d.busy, items, energyAt: d.energyAt, lunch: d.lunch, pins: d.pins, ...(d.postMeetingBufferMin !== undefined && { postMeetingBufferMin: d.postMeetingBufferMin }) });
    const missed = new Set(r.unscheduled.map((u) => u.key));
    const unscheduled: OutlookUnscheduled[] = [];
    for (const w of today) {
      if (!missed.has(w.key)) {
        placedOn[w.key] = d.date;
        remaining.delete(w.key);
      } else if (w.dueDay === d.date) {
        unscheduled.push({ key: w.key, title: w.title, minutes: w.minutes, reason: `no room before its deadline (${weekdayShort(d.date)} ${minuteToHHmm(w.dueMinute ?? d.range.end)})`, ...(w.taskId && { taskId: w.taskId }) });
      }
    }
    if (n === days.length - 1) {
      for (const w of remaining.values()) {
        if (unscheduled.some((u) => u.key === w.key)) continue;
        unscheduled.push({ key: w.key, title: w.title, minutes: w.minutes, reason: `doesn't fit in the next ${days.length} days`, ...(w.taskId && { taskId: w.taskId }) });
      }
    }
    out.push({ date: d.date, blocks: r.blocks, unscheduled, freeMinutes: r.freeMinutes, plannedMinutes: r.plannedMinutes });
  }
  return { days: out, placedOn };
}

// ---------- Deadline risk ----------

export type RiskStatus = "on_track" | "at_risk" | "wont_fit";

export interface RiskJob {
  key: string;
  /** Work left (minutes). */
  minutes: number;
  /** Deadline on the multi-day clock. */
  due: number;
}

export interface RiskResult {
  key: string;
  status: RiskStatus;
  minutes: number;
  due: number;
  /** Free minutes from now until the deadline. */
  capacityBefore: number;
  /** This job plus every earlier deadline's remaining work. */
  demandBefore: number;
  slack: number;
  /** Where the earliest-deadline-first packing put its first part (multi-day clock), if it fits. */
  firstStart?: number;
}

/** Too little margin to be safe: under an hour, or under half the remaining work. */
export const atRiskSlack = (minutes: number) => Math.max(60, Math.round(minutes / 2));

/**
 * on_track / at_risk / wont_fit for every deadline at once (they compete for the same free time):
 * wont_fit = the earliest-deadline-first packing finds no room; at_risk = it fits, but the free time left
 * before the deadline after this and every earlier deadline is under `atRiskSlack`.
 */
export function classifyDeadlines(jobs: RiskJob[], opts: { from: number; free: Span[]; bufferMin?: number; maxBlockMin?: number }): RiskResult[] {
  const feas = deadlineFeasibility(
    jobs.map((j): DeadlineJob => ({ key: j.key, minutes: j.minutes, due: j.due })),
    { from: opts.from, free: opts.free, bufferMin: opts.bufferMin ?? 10, maxBlockMin: opts.maxBlockMin ?? 90 },
  );
  return feas.jobs.map((j) => ({
    key: j.key,
    status: !j.fits ? "wont_fit" : j.slack < atRiskSlack(j.minutes) ? "at_risk" : "on_track",
    minutes: j.minutes,
    due: j.due,
    capacityBefore: j.capacityBefore,
    demandBefore: j.demandBefore,
    slack: j.slack,
    ...(j.blocks[0] && { firstStart: j.blocks[0][0] }),
  }));
}

/** [start, end) minus `taken`, merged and sorted. */
export function subtractSpans(range: Span, taken: Span[]): Span[] {
  const sorted = taken.filter(([a, b]) => b > range[0] && a < range[1] && b > a).sort((x, y) => x[0] - y[0]);
  const out: Span[] = [];
  let cursor = range[0];
  for (const [a, b] of sorted) {
    if (a > cursor) out.push([cursor, Math.min(a, range[1])]);
    cursor = Math.max(cursor, b);
    if (cursor >= range[1]) break;
  }
  if (cursor < range[1]) out.push([cursor, range[1]]);
  return out;
}

// ---------- Words (code-built; the model never makes these up) ----------

/** "45 min", "≈90 min" style without the sign: "90 min", "2 h", "2 h 30". */
export function minutesText(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 120) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}` : `${m / 60} h`;
}

/**
 * The morning brief's overcommitment guard: when today's work doesn't fit, one line per item saying
 * where the outlook tentatively put it. Empty when everything fits.
 */
export function overcommitLines(
  today: { unscheduled: Array<{ key: string; title: string; minutes: number }>; freeMinutes: number; plannedMinutes: number },
  placedOn: (u: { key: string; title: string }) => string | undefined,
  wontMakeDeadline: (u: { key: string; title: string }) => boolean = () => false,
): string {
  if (!today.unscheduled.length) return "";
  const demand = today.plannedMinutes + today.unscheduled.reduce((n, u) => n + u.minutes, 0);
  const lines = [`Doesn't fit today (≈${minutesText(demand)} of work, ≈${minutesText(today.freeMinutes)} free):`];
  for (const u of today.unscheduled) {
    const day = placedOn(u);
    const where = day ? `tentatively ${weekdayShort(day)}${wontMakeDeadline(u) ? ", after its deadline" : ""}` : "no room this week";
    lines.push(`• ${u.title} (≈${minutesText(u.minutes)}) → ${where}`);
  }
  return lines.join("\n");
}
