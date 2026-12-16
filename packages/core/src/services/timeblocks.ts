/**
 * Focus blocks for the calendar: fit work into real free time (deterministic), and validate any
 * proposed block against busy events and waking hours before it can be offered for approval.
 */
import { TZDate } from "@date-fns/tz";
import { type Span, blockedSpans, findFreeSlot, hhmmToMinute, snapUp } from "../planning/slots.ts";
import { localDate, localToDate, formatLocalShort } from "../time.ts";
import { toSpans } from "./calendar.ts";
import type { DayContext } from "./today.ts";

export interface FocusBlock {
  title: string;
  start: string; // ISO
  end: string; // ISO
  taskId?: string;
}

const minuteOf = (d: Date, tz: string) => {
  const l = new TZDate(d, tz);
  return l.getHours() * 60 + l.getMinutes();
};

function busySpans(ctx: DayContext): Span[] {
  return blockedSpans([], toSpans(ctx.events, ctx.day, ctx.tz));
}

const isoAt = (ctx: DayContext, minute: number) =>
  localToDate(ctx.day, `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`, ctx.tz).toISOString();

/**
 * Focus blocks for today's unfinished priorities. Uses the plan's timetable when there is one
 * (energy-aware, at the user's real pace); otherwise fits them into free gaps, earliest first.
 */
export function proposeBlocksForPlan(ctx: DayContext, opts: { maxBlocks?: number; defaultMinutes?: number } = {}): FocusBlock[] {
  const s = ctx.plan?.schedule;
  if (s) {
    const done = new Set(ctx.completedToday.map((c) => c.title.toLowerCase()));
    return s.blocks
      .filter((b) => (b.kind === "priority" || b.kind === "due" || b.kind === "learning") && b.start > ctx.minuteNow && !done.has(b.title.toLowerCase()))
      .slice(0, opts.maxBlocks ?? 4)
      .map((b) => ({ title: b.part ? `${b.title} (${b.part})` : b.title, start: isoAt(ctx, b.start), end: isoAt(ctx, b.end), ...(b.taskId && { taskId: b.taskId }) }));
  }
  return gapBlocks(ctx, opts);
}

function gapBlocks(ctx: DayContext, opts: { maxBlocks?: number; defaultMinutes?: number }): FocusBlock[] {
  const spans = busySpans(ctx);
  const range = { start: hhmmToMinute(ctx.profile.settings.wakeTime), end: Math.min(24 * 60, hhmmToMinute(ctx.profile.settings.sleepTime) || 24 * 60) };
  const done = new Set(ctx.completedToday.map((c) => c.title));
  const out: FocusBlock[] = [];
  let from = snapUp(ctx.minuteNow + 10);
  for (const p of ctx.plan?.priorities ?? []) {
    if (done.has(p.title) || out.length >= (opts.maxBlocks ?? 3)) continue;
    const task = ctx.ranked.find((t) => t.id === p.taskId);
    const minutes = Math.min(120, Math.max(25, task?.estMin ?? opts.defaultMinutes ?? 60));
    const start = findFreeSlot(spans, minutes, range, from);
    if (start === null) continue;
    const startDate = localToDate(ctx.day, `${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`, ctx.tz);
    out.push({ title: p.title, start: startDate.toISOString(), end: new Date(startDate.getTime() + minutes * 60_000).toISOString(), ...(p.taskId && { taskId: p.taskId }) });
    spans.push([start, start + minutes]);
    spans.sort((a, b) => a[0] - b[0]);
    from = start + minutes;
  }
  return out;
}

/** Reject blocks that are in the past, overlap busy events (or each other), or fall outside waking hours. */
export function validateBlocks(ctx: DayContext, blocks: FocusBlock[]): string | null {
  const spans = busySpans(ctx);
  const wake = hhmmToMinute(ctx.profile.settings.wakeTime);
  const sleep = hhmmToMinute(ctx.profile.settings.sleepTime) || 24 * 60;
  const mine: Span[] = [];
  for (const b of blocks) {
    const s = new Date(b.start);
    const e = new Date(b.end);
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()) || e <= s) return `"${b.title}": invalid times`;
    if (s < ctx.now) return `"${b.title}" starts in the past`;
    if (e.getTime() - s.getTime() > 4 * 3_600_000) return `"${b.title}" is longer than 4 hours`;
    if (localDate(s, ctx.tz) !== ctx.day) continue; // other days: no calendar data to check against here
    const a = minuteOf(s, ctx.tz);
    const z = a + (e.getTime() - s.getTime()) / 60_000;
    if (a < wake || z > sleep) return `"${b.title}" is outside waking hours`;
    const clash = [...spans, ...mine].find(([x, y]) => a < y && x < z);
    if (clash) return `"${b.title}" (${formatLocalShort(s, ctx.tz)}) overlaps something already scheduled`;
    mine.push([a, z]);
  }
  return null;
}
