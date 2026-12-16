/**
 * The user's daily rhythm: when they really break for lunch and when focused work stops.
 * Pure and deterministic. Learned from weekday activity (and lunch events on the calendar), each
 * needing enough days; explicit settings beat anything learned; otherwise the old defaults.
 */
import type { ProfileSettings } from "../db/schema.ts";
import { SLOT_MINUTES, hhmmToMinute, minuteToHHmm as hhmm } from "./slots.ts";

/** Weekday days needed before activity data is trusted. */
export const RHYTHM_MIN_DAYS = 5;
/** Days with a lunch event on the calendar before it counts as a habit. */
export const CALENDAR_LUNCH_MIN_DAYS = 3;
/** The defaults before anything is learned (the scheduler's original constants). */
export const DEFAULT_LUNCH = { start: 12 * 60 + 30, minutes: 45, latest: 14 * 60 + 30 };

/** Tracked activity starting at one local minute of one local day (seconds by kind). */
export interface ActivitySlot {
  day: string;
  /** ISO day of week: 1 = Monday … 7 = Sunday. */
  dow: number;
  /** Local minute of the day the block starts, and how long it spans. */
  start: number;
  minutes: number;
  /** Seconds of non-leisure activity (anything that isn't a break). */
  work: number;
  /** Seconds of focused work (deep work, learning). */
  focus: number;
}

export interface LunchEvent {
  day: string;
  /** Local minute of the day. */
  start: number;
  minutes: number;
}

export interface LearnedLunch {
  start: number;
  minutes: number;
  days: number;
  source: "calendar" | "activity";
}
export interface LearnedWorkEnd {
  minute: number;
  days: number;
}

export type RhythmSource = "override" | "calendar" | "activity" | "default";

export interface Rhythm {
  /** What the scheduler should protect: earliest start, latest end and length. */
  lunch: { start: number; minutes: number; earliest: number; latest: number; source: RhythmSource };
  workEnd: { minute: number; source: Exclude<RhythmSource, "calendar"> };
  /** What the data alone says (null = not enough of it yet), for hints in Settings. */
  learned: { lunch: LearnedLunch | null; workEnd: LearnedWorkEnd | null };
}

const SLOTS = (24 * 60) / SLOT_MINUTES;
/** A slot counts as active with ≥ 2 minutes of activity in it. */
const ACTIVE_SECONDS = 120;
const LUNCH_FROM = 11 * 60;
const LUNCH_UNTIL = 15 * 60 + 30;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
const round5 = (m: number) => Math.round(m / 5) * 5;
const isWeekday = (dow: number) => dow >= 1 && dow <= 5;

/** Per weekday: which 15-minute slots had work / focus in them. */
function slotMaps(slots: ActivitySlot[]): Map<string, { work: boolean[]; focus: boolean[]; focusSeconds: number }> {
  const days = new Map<string, { work: boolean[]; focus: boolean[]; focusSeconds: number }>();
  for (const s of slots) {
    if (!isWeekday(s.dow)) continue;
    const d = days.get(s.day) ?? { work: Array<boolean>(SLOTS).fill(false), focus: Array<boolean>(SLOTS).fill(false), focusSeconds: 0 };
    days.set(s.day, d);
    const first = Math.floor(s.start / SLOT_MINUTES);
    const n = Math.max(1, Math.ceil(Math.max(s.minutes, SLOT_MINUTES) / SLOT_MINUTES));
    for (let i = first; i < Math.min(SLOTS, first + n); i++) {
      if (s.work / n >= ACTIVE_SECONDS) d.work[i] = true;
      if (s.focus / n >= ACTIVE_SECONDS) d.focus[i] = true;
    }
    d.focusSeconds += s.focus;
  }
  return days;
}

/**
 * Lunch from activity: on each weekday, the longest idle gap (30–120 min) that starts between
 * 11:00 and 15:00 with work on both sides. Needs 5+ such days; then the median start and length.
 */
export function learnLunchFromActivity(slots: ActivitySlot[]): LearnedLunch | null {
  const gaps: Array<{ start: number; minutes: number }> = [];
  for (const { work } of slotMaps(slots).values()) {
    let best: { start: number; minutes: number } | null = null;
    for (let i = 1; i < SLOTS; ) {
      if (work[i] || !work[i - 1]) {
        i++;
        continue;
      }
      let j = i;
      while (j < SLOTS && !work[j]) j++;
      const start = i * SLOT_MINUTES;
      const minutes = (j - i) * SLOT_MINUTES;
      const bounded = j < SLOTS; // work again afterwards
      if (bounded && start >= LUNCH_FROM && start + 30 <= LUNCH_UNTIL && minutes >= 30 && minutes <= 120 && (!best || minutes > best.minutes)) best = { start, minutes };
      i = j;
    }
    if (best) gaps.push(best);
  }
  if (gaps.length < RHYTHM_MIN_DAYS) return null;
  return {
    start: round5(median(gaps.map((g) => g.start))),
    minutes: Math.min(90, Math.max(20, round5(median(gaps.map((g) => g.minutes))))),
    days: gaps.length,
    source: "activity",
  };
}

/** Lunch from the calendar: events named like lunch around midday on 3+ different days. */
export function learnLunchFromCalendar(events: LunchEvent[]): LearnedLunch | null {
  const byDay = new Map<string, LunchEvent>();
  for (const e of events) {
    if (e.start < 10 * 60 + 30 || e.start > 16 * 60 || e.minutes < 15 || e.minutes > 150) continue;
    if (!byDay.has(e.day)) byDay.set(e.day, e);
  }
  if (byDay.size < CALENDAR_LUNCH_MIN_DAYS) return null;
  const days = [...byDay.values()];
  return {
    start: round5(median(days.map((e) => e.start))),
    minutes: Math.min(120, Math.max(15, round5(median(days.map((e) => e.minutes))))),
    days: days.length,
    source: "calendar",
  };
}

/**
 * End of the working day: on each weekday with 30+ min of focused work, the end of the last slot
 * with focus in it. Needs 5+ days; then the median, on the 15-minute grid.
 */
export function learnWorkEnd(slots: ActivitySlot[]): LearnedWorkEnd | null {
  const ends: number[] = [];
  for (const d of slotMaps(slots).values()) {
    if (d.focusSeconds < 30 * 60) continue;
    const last = d.focus.lastIndexOf(true);
    if (last >= 0) ends.push((last + 1) * SLOT_MINUTES);
  }
  if (ends.length < RHYTHM_MIN_DAYS) return null;
  return { minute: Math.round(median(ends) / SLOT_MINUTES) * SLOT_MINUTES, days: ends.length };
}

type RhythmSettings = Pick<ProfileSettings, "wakeTime" | "sleepTime" | "lunchStart" | "lunchMinutes" | "workEndTime">;

/** Settings beat the calendar, the calendar beats activity, activity beats the defaults. Each field on its own. */
const MIN_LEARNED_WORKDAY_MIN = 6 * 60;

export function resolveRhythm(
  settings: RhythmSettings,
  learned: { activityLunch: LearnedLunch | null; calendarLunch: LearnedLunch | null; workEnd: LearnedWorkEnd | null },
): Rhythm {
  const wake = hhmmToMinute(settings.wakeTime);
  const sleep = hhmmToMinute(settings.sleepTime);
  const bed = sleep > wake ? sleep : 24 * 60;
  const lunchLearned = learned.calendarLunch ?? learned.activityLunch;

  const startOverride = settings.lunchStart ? hhmmToMinute(settings.lunchStart) : null;
  const minutesOverride = settings.lunchMinutes ?? null;
  const start = startOverride ?? lunchLearned?.start ?? DEFAULT_LUNCH.start;
  const minutes = minutesOverride ?? lunchLearned?.minutes ?? DEFAULT_LUNCH.minutes;
  const source: RhythmSource = startOverride !== null || minutesOverride !== null ? "override" : (lunchLearned?.source ?? "default");
  // The window lunch may move within if a meeting sits on it; the default keeps the old 12:30–14:30.
  const latest = source === "default" ? DEFAULT_LUNCH.latest : start + minutes + 60;

  // Work stops an hour before bed unless the user's real (or chosen) end of day says otherwise.
  const fallbackEnd = Math.max(wake + 60, bed - 60);
  const endOverride = settings.workEndTime ? hhmmToMinute(settings.workEndTime) : null;
  const clampEnd = (m: number) => Math.min(24 * 60, Math.max(wake + 60, m));
  // A learned end of day earlier than 6 hours after waking almost always means partial tracking
  // (e.g. only the morning laptop is tracked), not a 4-hour workday: ignore it rather than
  // cutting the timetable short. An explicit setting is always respected.
  const learnedEnd = learned.workEnd && learned.workEnd.minute >= wake + MIN_LEARNED_WORKDAY_MIN ? learned.workEnd : null;
  const workEnd: Rhythm["workEnd"] =
    endOverride !== null
      ? { minute: clampEnd(endOverride || 24 * 60), source: "override" }
      : learnedEnd
        ? { minute: clampEnd(Math.min(bed, learnedEnd.minute)), source: "activity" }
        : { minute: fallbackEnd, source: "default" };

  return {
    lunch: { start, minutes, earliest: start, latest, source },
    workEnd,
    learned: { lunch: lunchLearned, workEnd: learnedEnd },
  };
}

/**
 * The end of today's working range when planning from minute `from`. Replanning within an hour of
 * (or after) a learned end means the user is still going today: then only bedtime limits it.
 * An explicit setting is always respected.
 */
export function workEndFrom(rhythm: Pick<Rhythm, "workEnd">, settings: Pick<ProfileSettings, "wakeTime" | "sleepTime">, from: number): Rhythm["workEnd"] {
  if (rhythm.workEnd.source !== "activity" || from <= rhythm.workEnd.minute - 60) return rhythm.workEnd;
  const wake = hhmmToMinute(settings.wakeTime);
  const sleep = hhmmToMinute(settings.sleepTime);
  return { minute: Math.max(wake + 60, (sleep > wake ? sleep : 24 * 60) - 60), source: "default" };
}

/** "lunch ~13:15 (learned), work ends ~18:30 (learned)": a few words for chat context. */
export function rhythmLine(r: { lunch: { start: number; minutes: number; source: RhythmSource } | null; workEnd: { minute: number; source: RhythmSource } }): string {
  const tag = (s: RhythmSource) => (s === "override" ? "set by you" : s === "default" ? "assumed" : s === "calendar" ? "from your calendar" : "learned");
  const lunch = r.lunch ? `lunch ~${hhmm(r.lunch.start)} for ${r.lunch.minutes} min (${tag(r.lunch.source)})` : "lunch on your calendar";
  return `${lunch}, work ends ~${hhmm(r.workEnd.minute)} (${tag(r.workEnd.source)})`;
}
