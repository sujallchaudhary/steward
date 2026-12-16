/**
 * Clock times as people say them in chat ("18:00", "6pm", "6", "1:30", "noon", "4–5pm"), turned
 * into local minutes of the day. Pure and deterministic.
 *
 * The rule for a bare hour without am/pm ("6", "1:30"), so "put the gym at 6" means 18:00:
 *  - 12 is noon; an hour of 13+ or a leading zero ("06:00") is taken literally (24-hour clock).
 *  - 1–11: the morning time, unless it's before the user's wake time (then the afternoon/evening:
 *    "6" → 18:00 for someone up at 7:30), or it has already passed today while the evening time
 *    is still before bedtime ("9" at 10:00 → 21:00).
 */

export interface ClockContext {
  /** Now, as a local minute of the day. */
  minuteNow: number;
  /** Wake and sleep as local minutes (sleep ≤ wake means after midnight). */
  wake: number;
  sleep: number;
}

const TIME_RE = /^(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.|a|p)?$/;

interface Parsed {
  hour: number;
  minute: number;
  meridiem?: "am" | "pm";
  /** Written with a leading zero or as 24-hour time: never reinterpreted. */
  literal: boolean;
}

function parseOne(raw: string): Parsed | null {
  const t = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (t === "noon" || t === "midday") return { hour: 12, minute: 0, literal: true };
  if (t === "midnight") return { hour: 0, minute: 0, literal: true };
  // "1830" / "0600"
  const compact = /^(\d{2})(\d{2})$/.exec(t);
  const m = compact ? [t, compact[1], compact[2], undefined] : TIME_RE.exec(t);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  if (minute > 59 || hour > 23) return null;
  const meridiem = m[3] ? (m[3].startsWith("a") ? "am" : "pm") : undefined;
  if (meridiem && (hour < 1 || hour > 12)) return null;
  return { hour, minute, ...(meridiem && { meridiem }), literal: !meridiem && (hour === 0 || hour >= 13 || /^0\d/.test(m[1]!) || Boolean(compact)) };
}

function resolve(p: Parsed, ctx: ClockContext): number {
  if (p.meridiem) return ((p.hour % 12) + (p.meridiem === "pm" ? 12 : 0)) * 60 + p.minute;
  if (p.literal || p.hour === 12) return p.hour * 60 + p.minute;
  const am = p.hour * 60 + p.minute;
  const pm = am + 12 * 60;
  const bedtime = ctx.sleep > ctx.wake ? ctx.sleep : 24 * 60;
  if (am < ctx.wake) return pm;
  if (am < ctx.minuteNow && pm < bedtime) return pm;
  return am;
}

/** A single clock time → local minute of the day, or null if it isn't one. */
export function parseClockTime(text: string, ctx: ClockContext): number | null {
  const p = parseOne(text);
  return p ? resolve(p, ctx) : null;
}

/**
 * A time or a range ("4–5pm", "16:00-17:30", "11 to 1pm") → start and optional end minute.
 * In a range, the end's am/pm carries to the start when that keeps the start before the end.
 */
export function parseClockRange(text: string, ctx: ClockContext): { start: number; end?: number } | null {
  const parts = text.trim().split(/\s*(?:–|—|-|\bto\b|\buntil\b|\btill\b)\s*/i).filter(Boolean);
  if (parts.length === 1) {
    const start = parseClockTime(parts[0]!, ctx);
    return start === null ? null : { start };
  }
  if (parts.length !== 2) return null;
  const a = parseOne(parts[0]!);
  const b = parseOne(parts[1]!);
  if (!a || !b) return null;
  const end = resolve(b, ctx);
  let start: number;
  if (!a.meridiem && !a.literal && b.meridiem) {
    const same = resolve({ ...a, meridiem: b.meridiem }, ctx);
    start = same < end ? same : resolve({ ...a, meridiem: b.meridiem === "pm" ? "am" : "pm" }, ctx);
  } else if (!a.meridiem && !a.literal && a.hour !== 12) {
    // "4-5": both bare; resolve the start by the rule and keep the end after it.
    start = resolve(a, ctx);
    let endFix = b.literal || b.hour === 12 ? end : (b.hour % 12) * 60 + b.minute;
    if (!b.literal && b.hour !== 12) while (endFix <= start && endFix < 12 * 60) endFix += 12 * 60;
    return endFix > start ? { start, end: endFix } : null;
  } else {
    start = resolve(a, ctx);
  }
  return end > start ? { start, end } : null;
}
