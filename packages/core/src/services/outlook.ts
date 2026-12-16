/**
 * The scheduling horizon: a tentative week after today, and deadline risk. Deterministic (no LLM).
 *  - Today stays the committed plan (`buildSchedule`). Later days are tentative and live in
 *    `schedule_outlook`, rebuilt only when their inputs change (input hash), never written to a calendar.
 *  - Deadline risk compares remaining work (estimate × learned pace − focus time already logged) with free
 *    time before each deadline, earliest deadline first (`classifyDeadlines` → `deadlineFeasibility`).
 */
import { createHash } from "node:crypto";
import { TZDate } from "@date-fns/tz";
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type StoredSchedule, calendarEvents, modes, scheduleOutlook, schedulePins, tasks } from "../db/schema.ts";
import {
  MINUTES_PER_CLOCK_DAY,
  type OutlookDayInput,
  type OutlookUnscheduled,
  type OutlookWork,
  type RiskStatus,
  classifyDeadlines,
  minutesText,
  planOutlook,
  subtractSpans,
  weekdayShort,
} from "../planning/outlook.ts";
import type { Rhythm } from "../planning/rhythm.ts";
import { workEndFrom } from "../planning/rhythm.ts";
import { weekdayOf } from "../planning/habits.ts";
import { workHoursOn } from "../planning/workhours.ts";
import type { PinnedItem } from "../planning/schedule.ts";
import { type Span, SLOT_MINUTES, blockedSpans, hhmmToMinute, minuteToHHmm, snapUp } from "../planning/slots.ts";
import { formatLocalShort, localDate, localToDate } from "../time.ts";
import { type CalendarEvent, localDaysBetween, nextLocalDay, toSpans } from "./calendar.ts";
import type { SchedulePin } from "./pins.ts";
import { savePlan } from "./plans.ts";
import type { Profile } from "./profile.ts";
import { learnedRhythm } from "./rhythm.ts";
import { attachSchedule, buildSchedule, energyOf, energyProfile, learnedPace, plannedFor, workMinutes } from "./schedule.ts";
import type { Task } from "./tasks.ts";
import type { DayContext } from "./today.ts";

/** Tentative days after today. */
export const OUTLOOK_DAYS = 6;
/** Deadline risk looks this far ahead (calendar sync covers 14 days). */
export const RISK_HORIZON_DAYS = 14;
const DAY_MS = 86_400_000;
const OPEN_FOR_PLANNING = ["done", "dropped", "waiting"] as const;

export interface OutlookDayView {
  date: string;
  blocks: StoredSchedule["blocks"];
  unscheduled: OutlookUnscheduled[];
  freeMinutes: number;
  plannedMinutes: number;
}

export interface Outlook {
  /** The committed day, from today's stored timetable (null before there's a plan). */
  today: { date: string; plannedMinutes: number; freeMinutes: number; unscheduled: StoredSchedule["unscheduled"] } | null;
  days: OutlookDayView[];
  /** Work that won't make its deadline (or doesn't fit at all) within the horizon. */
  wontFit: Array<OutlookUnscheduled & { date: string }>;
  computedAt: string;
}

// ---------- Inputs shared by the outlook and risk ----------

/** Non-cancelled events overlapping each local day in [from, to]. One query. */
async function eventsByDay(db: DB, from: string, to: string, tz: string): Promise<Map<string, CalendarEvent[]>> {
  const start = localToDate(from, "00:00", tz);
  const end = localToDate(nextLocalDay(to), "00:00", tz);
  const rows = await db
    .select()
    .from(calendarEvents)
    .where(and(lt(calendarEvents.start, end), gt(calendarEvents.end, start), ne(calendarEvents.status, "cancelled")))
    .orderBy(asc(calendarEvents.start));
  const out = new Map<string, CalendarEvent[]>();
  for (const day of localDaysBetween(from, to)) {
    const a = localToDate(day, "00:00", tz);
    const b = localToDate(nextLocalDay(day), "00:00", tz);
    out.set(day, rows.filter((e) => e.start < b && e.end > a));
  }
  return out;
}

async function pinsByDay(db: DB, from: string, to: string): Promise<Map<string, SchedulePin[]>> {
  const rows = await db
    .select()
    .from(schedulePins)
    .where(and(gte(schedulePins.date, from), lte(schedulePins.date, to), isNull(schedulePins.removedAt)))
    .orderBy(asc(schedulePins.startMin), asc(schedulePins.createdAt));
  const out = new Map<string, SchedulePin[]>();
  for (const p of rows) out.set(p.date, [...(out.get(p.date) ?? []), p]);
  return out;
}

/**
 * Working range of a later day: that weekday's working hours when set in Settings (a day off is an
 * empty range, so work rolls on), otherwise wake time to the usual end of work (set or learned).
 */
export function workRangeFor(settings: Profile["settings"], rhythm: Pick<Rhythm, "workEnd">, date: string): { start: number; end: number } {
  const hours = workHoursOn(settings, weekdayOf(date));
  if (hours === null) return { start: hhmmToMinute(settings.wakeTime), end: hhmmToMinute(settings.wakeTime) };
  if (hours) return hours;
  return { start: hhmmToMinute(settings.wakeTime), end: rhythm.workEnd.minute };
}

const lunchOnCalendar = (events: CalendarEvent[]) => events.some((e) => !e.allDay && /lunch/i.test(e.summary ?? ""));
const busyOf = (events: CalendarEvent[], day: string, tz: string): Span[] => blockedSpans([], toSpans(events, day, tz));

const toPinned = (p: SchedulePin, task?: Pick<Task, "energy">): PinnedItem => ({
  id: p.id,
  title: p.title,
  start: p.startMin,
  minutes: p.minutes,
  keepFree: p.keepFree,
  lunch: !p.keepFree && !p.taskId && !p.learningItemId && /\blunch\b/i.test(p.title),
  ...(p.taskId && { taskId: p.taskId }),
  ...(p.learningItemId && { learningItemId: p.learningItemId }),
  ...(task?.energy && { energy: task.energy }),
});

const minuteOf = (d: Date, tz: string) => {
  const l = new TZDate(d, tz);
  return l.getHours() * 60 + l.getMinutes();
};

// ---------- Outlook ----------

/**
 * The tentative week. Reads `schedule_outlook` when nothing it depends on changed (input hash); otherwise
 * rolls today's leftovers and upcoming work (due or planned within the horizon) forward with the day
 * scheduler and stores the result. Cheap to call on every page load, after the morning plan or a reshuffle.
 */
export async function getOutlook(db: DB, ctx: DayContext, opts: { force?: boolean } = {}): Promise<Outlook> {
  const { tz, profile } = ctx;
  const dates = Array.from({ length: OUTLOOK_DAYS }, (_, i) => nextLocalDay(ctx.day, i + 1));
  const first = dates[0]!;
  const last = dates.at(-1)!;
  const horizonEnd = localToDate(nextLocalDay(last), "00:00", tz);
  const stored = ctx.plan?.schedule ?? null;
  const committed = new Set((stored?.blocks ?? []).map((b) => b.taskId).filter((x): x is string => !!x));
  const leftovers = (stored?.unscheduled ?? []).filter((u) => !u.key.startsWith("learn:"));
  const leftoverIds = leftovers.map((u) => u.key).filter((k) => /^[0-9a-f-]{36}$/.test(k));

  const [rows, pace, energy, rhythm, events, pins] = await Promise.all([
    db
      .select()
      .from(tasks)
      .where(
        and(
          notInArray(tasks.status, [...OPEN_FOR_PLANNING]),
          or(and(isNotNull(tasks.dueAt), lt(tasks.dueAt, horizonEnd)), and(isNotNull(tasks.scheduledFor), lte(tasks.scheduledFor, last)), leftoverIds.length ? inArray(tasks.id, leftoverIds) : sql`false`),
        ),
      ),
    learnedPace(db, ctx.now),
    energyProfile(db, profile, ctx.now),
    learnedRhythm(db, profile, ctx.now),
    eventsByDay(db, first, last, tz),
    pinsByDay(db, first, last),
  ]);

  const s = profile.settings;
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        day: ctx.day,
        plan: ctx.plan ? [ctx.plan.id, ctx.plan.version, stored?.builtAt ?? null] : null,
        tasks: [...rows].sort((a, b) => (a.id < b.id ? -1 : 1)).map((t) => [t.id, t.updatedAt, t.status, t.dueAt, t.scheduledFor, t.estMin, t.energy, t.kind, t.title, t.snoozedUntil, t.priority]),
        events: dates.map((d) => (events.get(d) ?? []).map((e) => [e.id, e.start, e.end, e.busy, e.allDay, e.status, lunchOnCalendar([e])])),
        pins: dates.map((d) => (pins.get(d) ?? []).map((p) => [p.id, p.startMin, p.minutes, p.taskId, p.keepFree, p.title])),
        settings: [s.wakeTime, s.sleepTime],
        pace,
        rhythm: [rhythm.lunch, rhythm.workEnd],
        energy: Array.from({ length: 24 }, (_, h) => energy.at(h * 60)),
      }),
    )
    .digest("hex")
    .slice(0, 32);

  const existing = await db.select().from(scheduleOutlook).where(inArray(scheduleOutlook.date, dates));
  const fresh = !opts.force && existing.length === dates.length && existing.every((r) => r.inputHash === hash);
  let views: OutlookDayView[];
  let computedAt: Date;
  if (fresh) {
    const byDate = new Map(existing.map((r) => [r.date, r]));
    views = dates.map((d) => {
      const r = byDate.get(d)!;
      return { date: d, blocks: r.blocks, unscheduled: r.unscheduled, freeMinutes: r.freeMinutes, plannedMinutes: r.plannedMinutes };
    });
    computedAt = existing.reduce((m, r) => (r.computedAt > m ? r.computedAt : m), existing[0]!.computedAt);
  } else {
    const byId = new Map(rows.map((t) => [t.id, t]));
    const work: OutlookWork[] = [];
    const seen = new Set<string>();
    const workFor = (t: Task, rank: number): OutlookWork => {
      const snoozeDay = t.snoozedUntil && t.snoozedUntil > ctx.now ? localDate(t.snoozedUntil, tz) : undefined;
      const from = [t.scheduledFor, snoozeDay].filter((x): x is string => !!x && x > first).sort().at(-1);
      return {
        key: t.id,
        title: t.title,
        minutes: plannedFor(t, pace).minutes,
        energy: energyOf(t, "task"),
        rank,
        taskId: t.id,
        ...(t.dueAt && { dueDay: localDate(t.dueAt, tz), dueMinute: minuteOf(t.dueAt, tz) }),
        ...(from && { availableFrom: from }),
      };
    };
    // Today's leftovers go first, in the plan's order.
    leftovers.forEach((u, i) => {
      const t = byId.get(u.key);
      if (t) work.push(workFor(t, i));
      else if (!/^[0-9a-f-]{36}$/.test(u.key)) work.push({ key: `today:${u.key}`, title: u.title, minutes: u.minutes, energy: "medium", rank: i });
      seen.add(u.key);
    });
    // Then everything else not committed today: earliest deadline, then planned day, then priority.
    const rest = rows
      .filter((t) => !seen.has(t.id) && !committed.has(t.id))
      .sort(
        (a, b) =>
          (a.dueAt?.getTime() ?? Infinity) - (b.dueAt?.getTime() ?? Infinity) ||
          (a.scheduledFor ?? "9999").localeCompare(b.scheduledFor ?? "9999") ||
          b.priority - a.priority ||
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.id < b.id ? -1 : 1),
      );
    rest.forEach((t, i) => work.push(workFor(t, 100 + i)));

    const days: OutlookDayInput[] = dates.map((d) => {
      const evs = events.get(d) ?? [];
      return {
        date: d,
        range: workRangeFor(s, rhythm, d),
        busy: busyOf(evs, d, tz),
        energyAt: energy.at,
        lunch: lunchOnCalendar(evs) ? null : { earliest: rhythm.lunch.earliest, latest: rhythm.lunch.latest, minutes: rhythm.lunch.minutes },
        pins: (pins.get(d) ?? []).map((p) => toPinned(p, p.taskId ? byId.get(p.taskId) : undefined)),
        postMeetingBufferMin: s.postMeetingBufferMin,
      };
    });
    const plan = planOutlook(days, work);
    computedAt = ctx.now;
    views = plan.days.map((d) => ({ date: d.date, blocks: d.blocks, unscheduled: d.unscheduled, freeMinutes: d.freeMinutes, plannedMinutes: d.plannedMinutes }));
    await db.transaction(async (tx) => {
      // Only the coming days are kept: yesterday's tentative plan is history (today has a real one).
      await tx.delete(scheduleOutlook).where(or(lt(scheduleOutlook.date, first), gt(scheduleOutlook.date, last)));
      for (const v of views) {
        const row = { date: v.date, blocks: v.blocks, unscheduled: v.unscheduled, freeMinutes: v.freeMinutes, plannedMinutes: v.plannedMinutes, inputHash: hash, computedAt };
        await tx.insert(scheduleOutlook).values(row).onConflictDoUpdate({ target: scheduleOutlook.date, set: row });
      }
    });
  }

  return {
    today: stored ? { date: ctx.day, plannedMinutes: stored.plannedMinutes, freeMinutes: stored.freeMinutes, unscheduled: stored.unscheduled } : null,
    days: views,
    wontFit: views.flatMap((v) => v.unscheduled.map((u) => ({ ...u, date: v.date }))),
    computedAt: computedAt.toISOString(),
  };
}

/** The tentative day a piece of today's work landed on (by task id, else title). */
export function tentativeDayFor(outlook: Pick<Outlook, "days">, u: { key: string; title: string }): string | undefined {
  return outlook.days.find((d) => d.blocks.some((b) => (b.taskId ? b.taskId === u.key : b.title === u.title)))?.date;
}

/** Plain text for the `schedule_outlook` tool. */
export function renderOutlook(o: Outlook, risks: DeadlineRisk[], tz: string): string {
  const lines: string[] = [];
  if (o.today) {
    lines.push(`Today ${o.today.date} (committed): ${minutesText(o.today.plannedMinutes)} planned of ${minutesText(o.today.freeMinutes)} free${o.today.unscheduled.length ? `; doesn't fit: ${o.today.unscheduled.map((u) => u.title).join("; ")}` : ""}`);
  } else lines.push("Today: no plan yet.");
  for (const d of o.days) {
    const work = d.blocks.filter((b) => b.kind !== "lunch" && b.kind !== "free");
    const items = work.map((b) => `${minuteToHHmm(b.start)}–${minuteToHHmm(b.end)} ${b.title}${b.part ? ` (part ${b.part})` : ""}`).join("; ");
    lines.push(`${weekdayShort(d.date)} ${d.date} (tentative): ${items || "nothing planned"} · ${minutesText(d.plannedMinutes)} of ${minutesText(d.freeMinutes)} free`);
  }
  if (o.wontFit.length) lines.push(`Won't fit: ${o.wontFit.map((u) => `${u.title} (${u.reason})`).join("; ")}`);
  const risky = risks.filter((r) => r.status !== "on_track");
  if (risky.length) lines.push(`Deadline risk: ${risky.map((r) => riskSummary(r, tz)).join("; ")}`);
  lines.push("Later days are tentative: they shift as today goes and aren't on the calendar.");
  return lines.join("\n");
}

// ---------- Deadline risk ----------

export interface DeadlineRisk {
  taskId: string;
  title: string;
  due: Date;
  status: RiskStatus;
  /** Work left: estimate × pace, minus focus time already logged on it. */
  remainingMin: number;
  focusedMin: number;
  /** Free working minutes from now until the deadline. */
  freeBeforeMin: number;
  /** This task plus every earlier deadline's remaining work. */
  demandBeforeMin: number;
  slackMin: number;
  /** Where an earliest-deadline-first packing would start it (local date + minute), if it fits. */
  firstSlot?: { date: string; minute: number };
}

/** Focus minutes logged per task (sessions capped at 4 h, running ones up to now). */
async function focusMinutes(db: DB, taskIds: string[], now: Date): Promise<Map<string, number>> {
  if (!taskIds.length) return new Map();
  const rows = await db
    .select({
      taskId: modes.taskId,
      minutes: sql<number>`sum(least(240, greatest(0, extract(epoch from (least(coalesce(${modes.endedAt}, ${modes.until}, ${modes.startedAt}), ${now.toISOString()}::timestamptz) - ${modes.startedAt})) / 60)))::float8`,
    })
    .from(modes)
    .where(and(inArray(modes.taskId, taskIds), eq(modes.kind, "focus")))
    .groupBy(modes.taskId);
  return new Map(rows.filter((r) => r.taskId).map((r) => [r.taskId!, r.minutes]));
}

/**
 * on_track / at_risk / wont_fit for every open task due in the next two weeks (overdue ones are `due_soon`'s
 * job). Free time: today from now to the end of work, later days the working range, minus calendar events,
 * pins, lunch, and today's committed blocks for other work.
 */
export async function deadlineRisks(db: DB, ctx: DayContext): Promise<DeadlineRisk[]> {
  const { tz, profile, now } = ctx;
  const due = await db
    .select()
    .from(tasks)
    .where(and(notInArray(tasks.status, [...OPEN_FOR_PLANNING]), gt(tasks.dueAt, now), lte(tasks.dueAt, new Date(now.getTime() + RISK_HORIZON_DAYS * DAY_MS))));
  if (!due.length) return [];
  const ids = new Set(due.map((t) => t.id));
  const lastDay = due.map((t) => localDate(t.dueAt!, tz)).sort().at(-1)!;
  const dates = localDaysBetween(ctx.day, lastDay);
  const [pace, rhythm, events, pins, focused] = await Promise.all([
    learnedPace(db, now),
    learnedRhythm(db, profile, now),
    eventsByDay(db, ctx.day, lastDay, tz),
    pinsByDay(db, ctx.day, lastDay),
    focusMinutes(db, [...ids], now),
  ]);

  const s = profile.settings;
  const wake = hhmmToMinute(s.wakeTime);
  const from = snapUp(Math.max(ctx.minuteNow + 5, wake));
  const free: Span[] = [];
  dates.forEach((d, i) => {
    const evs = events.get(d) ?? [];
    const todayHours = i === 0 ? workHoursOn(s, weekdayOf(d)) : undefined;
    const range =
      i === 0
        ? todayHours === null
          ? { start: from, end: from }
          : { start: Math.max(from, todayHours?.start ?? from), end: todayHours?.end ?? workEndFrom(rhythm, s, from).minute }
        : workRangeFor(s, rhythm, d);
    if (range.end <= range.start) return;
    const buffer = Math.max(5, s.postMeetingBufferMin ?? 0);
    const taken: Span[] = busyOf(evs, d, tz).map(([a, b]): Span => [a, b + buffer]);
    if (!lunchOnCalendar(evs)) taken.push([rhythm.lunch.start, rhythm.lunch.start + rhythm.lunch.minutes]);
    for (const p of pins.get(d) ?? []) if (!p.taskId || !ids.has(p.taskId)) taken.push([p.startMin, p.startMin + p.minutes]);
    // Today's timetable is committed: its blocks for other work aren't free for these deadlines.
    if (i === 0) for (const b of ctx.plan?.schedule?.blocks ?? []) if (!b.taskId || !ids.has(b.taskId)) taken.push([b.start, b.end]);
    for (const [a, b] of subtractSpans([range.start, range.end], taken)) free.push([a + i * MINUTES_PER_CLOCK_DAY, b + i * MINUTES_PER_CLOCK_DAY]);
  });

  const byId = new Map(due.map((t) => [t.id, t]));
  const jobs = due.map((t) => {
    const work = workMinutes(t, pace);
    const left = Math.max(SLOT_MINUTES, snapUp(work - (focused.get(t.id) ?? 0)));
    const dayIndex = localDaysBetween(ctx.day, localDate(t.dueAt!, tz)).length - 1;
    return { key: t.id, minutes: left, due: dayIndex * MINUTES_PER_CLOCK_DAY + minuteOf(t.dueAt!, tz) };
  });
  return classifyDeadlines(jobs, { from, free }).map((r) => {
    const t = byId.get(r.key)!;
    return {
      taskId: t.id,
      title: t.title,
      due: t.dueAt!,
      status: r.status,
      remainingMin: r.minutes,
      focusedMin: Math.round(focused.get(t.id) ?? 0),
      freeBeforeMin: r.capacityBefore,
      demandBeforeMin: r.demandBefore,
      slackMin: r.slack,
      ...(r.firstStart !== undefined && {
        firstSlot: { date: dates[Math.floor(r.firstStart / MINUTES_PER_CLOCK_DAY)] ?? lastDay, minute: r.firstStart % MINUTES_PER_CLOCK_DAY },
      }),
    };
  });
}

/** Code-built words for a risk (the observer and the brief use these numbers as is). */
export function riskSummary(r: Pick<DeadlineRisk, "title" | "due" | "status" | "remainingMin" | "freeBeforeMin" | "demandBeforeMin">, tz: string): string {
  const due = formatLocalShort(r.due, tz);
  const others = r.demandBeforeMin - r.remainingMin;
  const competing = others > 0 ? ` (plus ${minutesText(others)} for earlier deadlines)` : "";
  if (r.status === "wont_fit") return `"${r.title}" won't fit before its deadline ${due}: about ${minutesText(r.remainingMin)} of work left${competing}, ${minutesText(r.freeBeforeMin)} free before then`;
  if (r.status === "at_risk") return `"${r.title}" is at risk for its deadline ${due}: about ${minutesText(r.remainingMin)} of work left${competing}, only ${minutesText(r.freeBeforeMin)} free before then`;
  return `"${r.title}" is on track for ${due}`;
}

/**
 * "Plan it" for a deadline at risk: when the earliest-deadline-first packing starts it today (or nothing
 * fits at all), add it to today's priorities and rebuild today's timetable; otherwise plan it for the day
 * the packing starts it (scheduled_for), which the outlook picks up.
 */
export async function planTaskSoon(
  db: DB,
  ctx: DayContext,
  taskId: string,
): Promise<{ where: "today"; block: { start: number; end: number } | null } | { where: "later"; date: string } | { where: "closed" }> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task || task.status === "done" || task.status === "dropped") return { where: "closed" };
  const risk = (await deadlineRisks(db, ctx)).find((r) => r.taskId === taskId);
  const later = risk?.firstSlot && risk.firstSlot.date > ctx.day ? risk.firstSlot.date : undefined;
  if (later) {
    await db.update(tasks).set({ scheduledFor: later, ...(task.status === "inbox" && { status: "scheduled" as const }) }).where(eq(tasks.id, taskId));
    return { where: "later", date: later };
  }
  const priorities = ctx.plan?.priorities ?? [];
  const inPlan = priorities.some((p) => p.taskId === taskId);
  const stored = ctx.plan?.schedule;
  const plan = await savePlan(db, ctx.day, {
    // A plan keeps at most 5 priorities; a full one gets it at the head of the queue instead.
    priorities: inPlan || priorities.length >= 5 ? priorities : [...priorities, { taskId, title: task.title, why: "deadline at risk" }],
    queue: [...(!inPlan && priorities.length >= 5 ? [{ taskId, title: task.title }] : []), ...(ctx.plan?.queue ?? []).filter((q) => q.taskId !== taskId)],
    rationale: `planned "${task.title}" (deadline at risk)`,
  });
  const schedule = await buildSchedule(db, { ...ctx, plan }, stored?.blocks.length ? { previous: { blocks: stored.blocks } } : {});
  await attachSchedule(db, plan.id, schedule);
  const blocks = schedule.blocks.filter((b) => b.taskId === taskId);
  return { where: "today", block: blocks.length ? { start: blocks[0]!.start, end: blocks.at(-1)!.end } : null };
}
