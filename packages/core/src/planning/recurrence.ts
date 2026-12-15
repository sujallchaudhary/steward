/**
 * Recurring tasks: parse a compact rule and compute the next occurrence in the user's timezone.
 *
 * The date arithmetic is ported from Tududi `backend/modules/tasks/recurringTaskService.js`
 * (https://github.com/chrisvel/tududi, MIT License, © Chris Veleris): month-end clamping
 * (31 Jan + 1 month = 28/29 Feb, never 3 Mar), weekday math in the user's timezone, and interval
 * skipping for multi-weekday patterns. See THIRD_PARTY_NOTICES.md.
 *
 * Rule grammar (what the LLM and users write):
 *   daily | weekdays | weekly:MO,TH | monthly:15 | monthly:last | monthly:2TH (2nd Thursday)
 *   optional "/N" suffix = every N periods, e.g. "daily/3", "weekly:MO/2", "monthly:last/3"
 */
import { TZDate } from "@date-fns/tz";

export type RecurrenceRule =
  | { type: "daily"; interval: number }
  | { type: "weekly"; interval: number; weekdays: number[] }
  | { type: "monthly"; interval: number; monthDay: number }
  | { type: "monthly_last_day"; interval: number }
  | { type: "monthly_weekday"; interval: number; weekday: number; weekOfMonth: number };

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

export function parseRecurrence(input: string): RecurrenceRule {
  const raw = input.trim().toLowerCase();
  const [body, intervalPart] = raw.split("/");
  const interval = intervalPart === undefined ? 1 : Number(intervalPart);
  if (!body || !Number.isInteger(interval) || interval < 1 || interval > 52) {
    throw new Error(`Invalid recurrence "${input}"`);
  }
  if (body === "daily") return { type: "daily", interval };
  if (body === "weekdays") return { type: "weekly", interval, weekdays: [1, 2, 3, 4, 5] };
  const [kind, arg] = body.split(":");
  if (kind === "weekly") {
    const weekdays = (arg ?? "")
      .split(",")
      .map((d) => DAYS.indexOf(d.trim().toUpperCase() as (typeof DAYS)[number]))
      .filter((d) => d >= 0);
    if (weekdays.length === 0) throw new Error(`Weekly recurrence needs days, e.g. "weekly:MO,TH" (got "${input}")`);
    return { type: "weekly", interval, weekdays: [...new Set(weekdays)].sort((a, b) => a - b) };
  }
  if (kind === "monthly") {
    if (arg === "last") return { type: "monthly_last_day", interval };
    const nth = arg?.match(/^([1-5])(su|mo|tu|we|th|fr|sa)$/);
    if (nth) {
      return {
        type: "monthly_weekday",
        interval,
        weekOfMonth: Number(nth[1]),
        weekday: DAYS.indexOf(nth[2]!.toUpperCase() as (typeof DAYS)[number]),
      };
    }
    const day = Number(arg);
    if (Number.isInteger(day) && day >= 1 && day <= 31) return { type: "monthly", interval, monthDay: day };
  }
  throw new Error(`Invalid recurrence "${input}". Use daily, weekdays, weekly:MO,TH, monthly:15, monthly:last or monthly:2TH (optionally /N).`);
}

/**
 * Run a calculation on the user's *local* calendar fields (represented as a UTC-field Date), then
 * convert the result back to a real instant in that timezone.
 */
function inLocalTime(from: Date, tz: string, calc: (localAsUtc: Date) => Date): Date {
  const l = new TZDate(from, tz);
  const shifted = new Date(
    Date.UTC(l.getFullYear(), l.getMonth(), l.getDate(), l.getHours(), l.getMinutes(), l.getSeconds(), l.getMilliseconds()),
  );
  const n = calc(shifted);
  return new Date(
    new TZDate(
      n.getUTCFullYear(),
      n.getUTCMonth(),
      n.getUTCDate(),
      n.getUTCHours(),
      n.getUTCMinutes(),
      n.getUTCSeconds(),
      n.getUTCMilliseconds(),
      tz,
    ).getTime(),
  );
}

function daily(from: Date, interval: number): Date {
  const d = new Date(from);
  d.setUTCDate(d.getUTCDate() + interval);
  return d;
}

function weekly(from: Date, interval: number, weekdays: number[]): Date {
  const d = new Date(from);
  const current = d.getUTCDay();
  let daysToNext: number | null = null;
  for (let i = 1; i <= 7; i++) {
    if (weekdays.includes((current + i) % 7)) {
      daysToNext = i;
      break;
    }
  }
  if (daysToNext === null) {
    daysToNext = interval * 7;
  } else if (daysToNext < 7) {
    const isAdjacent = daysToNext === 1;
    const isOnLast = current === Math.max(...weekdays);
    const isOnSundayWithHigher = current === 0 && weekdays.every((x) => x >= 0);
    const isOffPattern = !weekdays.includes(current);
    if (interval > 1 && (isOffPattern || (!isAdjacent && (isOnLast || isOnSundayWithHigher)))) {
      daysToNext += (interval - 1) * 7;
    }
  } else {
    daysToNext += (interval - 1) * 7;
  }
  d.setUTCDate(d.getUTCDate() + daysToNext);
  return d;
}

function targetMonth(from: Date, interval: number) {
  const total = from.getUTCMonth() + interval;
  return { year: from.getUTCFullYear() + Math.floor(total / 12), month: total % 12 };
}

function withTime(y: number, m: number, d: number, from: Date): Date {
  return new Date(Date.UTC(y, m, d, from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds()));
}

function monthly(from: Date, interval: number, monthDay: number): Date {
  const { year, month } = targetMonth(from, interval);
  const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return withTime(year, month, Math.min(monthDay, maxDay), from);
}

function monthlyLastDay(from: Date, interval: number): Date {
  const { year, month } = targetMonth(from, interval);
  return withTime(year, month + 1, 0, from);
}

function monthlyWeekday(from: Date, interval: number, weekday: number, weekOfMonth: number): Date {
  const { year, month } = targetMonth(from, interval);
  const firstWeekday = new Date(Date.UTC(year, month, 1)).getUTCDay();
  let day = 1 + ((weekday - firstWeekday + 7) % 7) + (weekOfMonth - 1) * 7;
  // "5th Friday" in a month with four: fall back to the last one.
  if (new Date(Date.UTC(year, month, day)).getUTCMonth() !== month) day -= 7;
  return withTime(year, month, day, from);
}

/** The next occurrence strictly after `from`, in tz. */
export function nextOccurrence(rule: RecurrenceRule, from: Date, tz: string): Date {
  return inLocalTime(from, tz, (d) => {
    switch (rule.type) {
      case "daily":
        return daily(d, rule.interval);
      case "weekly":
        return weekly(d, rule.interval, rule.weekdays);
      case "monthly":
        return monthly(d, rule.interval, rule.monthDay);
      case "monthly_last_day":
        return monthlyLastDay(d, rule.interval);
      case "monthly_weekday":
        return monthlyWeekday(d, rule.interval, rule.weekday, rule.weekOfMonth);
    }
  });
}

/**
 * Advance a recurring item past `now`: from its anchor (due date, or completion time when it had
 * none), step occurrence by occurrence until the result is in the future. Missed occurrences are
 * skipped, not stacked up.
 */
export function advancePast(rule: RecurrenceRule, anchor: Date, now: Date, tz: string): Date {
  let next = nextOccurrence(rule, anchor, tz);
  for (let guard = 0; next <= now && guard < 1000; guard++) next = nextOccurrence(rule, next, tz);
  return next;
}
