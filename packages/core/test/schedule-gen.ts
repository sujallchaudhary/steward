/**
 * Random-day generator and timetable invariants for the day scheduler's property tests
 * (schedule-properties.test.ts). Seeded, so every failing case is reproducible from its seed:
 * `buildDaySchedule(genCase(seed))`, then `violations(input, result)`.
 */
import type { Energy } from "../src/db/schema.ts";
import { type ScheduleHabit, type ScheduleInput, type ScheduleItem, type ScheduleResult, WORK_KINDS } from "../src/planning/schedule.ts";
import { MINUTES_PER_DAY, SLOT_MINUTES, type Span, snapUp } from "../src/planning/slots.ts";

// ---------- Seeded PRNG (mulberry32) ----------
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)); // inclusive
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const chance = (p: number) => next() < p;
  return { next, int, pick, chance };
}

const ENERGIES: readonly Energy[] = ["high", "medium", "low"];
const KINDS: readonly ScheduleItem["kind"][] = ["priority", "due", "task", "learning"];
const GRID_MINUTES = [15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 210, 240, 300, 360] as const;

/** A random but realistic day. Same seed → same case. */
export function genCase(seed: number): ScheduleInput {
  const r = rng(seed);
  // Day range: usually a normal waking day, sometimes odd minutes, sometimes running to midnight.
  const start = r.chance(0.7) ? r.pick([6, 7, 8, 9]) * 60 + r.pick([0, 0, 30, 45]) : r.int(0, 14 * 60);
  const end = r.chance(0.15) ? MINUTES_PER_DAY : Math.min(MINUTES_PER_DAY, start + (r.chance(0.1) ? r.int(15, 120) : r.int(4 * 60, 17 * 60)));
  const range = { start, end };
  // "Now": before the day, inside it at odd minutes, or after it.
  const from = r.chance(0.1) ? r.int(0, start) : r.chance(0.05) ? r.int(end, MINUTES_PER_DAY + 30) : r.int(start, end);

  const busy: Span[] = [];
  const nEvents = r.chance(0.1) ? 0 : r.int(0, 9);
  for (let i = 0; i < nEvents; i++) {
    const shape = r.next();
    if (shape < 0.03) busy.push([0, MINUTES_PER_DAY]); // an all-day block that got through
    else if (shape < 0.06) busy.push([range.start, range.end]);
    else if (shape < 0.25 && busy.length) {
      const prev = busy.at(-1)!;
      busy.push([prev[1], prev[1] + r.pick([15, 30, 60])]); // adjacent
    } else if (shape < 0.4 && busy.length) {
      const prev = busy.at(-1)!;
      busy.push([prev[0] + r.int(0, 30), prev[1] + r.int(-10, 60)]); // overlapping
    } else if (shape < 0.45) {
      const a = r.int(start, end);
      busy.push([a, a]); // zero-length
    } else {
      const a = r.int(start - 60, end) + (r.chance(0.5) ? 0 : r.pick([-7, 3, 13]));
      busy.push([a, a + r.pick([5, 10, 15, 25, 30, 45, 50, 60, 90, 120, 180])]);
    }
  }

  const items: ScheduleItem[] = [];
  const nItems = r.chance(0.08) ? 0 : r.int(1, 10);
  for (let i = 0; i < nItems; i++) {
    const minutes = r.chance(0.08) ? r.int(1, 200) : r.pick(GRID_MINUTES);
    const kind = r.pick(KINDS);
    const item: ScheduleItem = { key: `k${i}`, title: `item ${i}`, minutes, kind, energy: r.pick(ENERGIES), rank: r.chance(0.2) ? 5 : r.int(0, 40) };
    const d = r.next();
    if (d < 0.15) item.dueMinute = from + r.int(15, 180); // tight
    else if (d < 0.25) item.dueMinute = from + r.int(181, 12 * 60); // later today
    else if (d < 0.3) item.dueMinute = from + Math.max(0, minutes - r.int(5, 60)); // impossible
    else if (d < 0.35) item.dueMinute = from - r.int(1, 300); // already passed
    else if (d < 0.38) item.dueMinute = r.int(0, MINUTES_PER_DAY);
    items.push(item);
  }

  const levels = Array.from({ length: 24 }, () => r.pick(ENERGIES));
  const energyAt = (m: number): Energy => levels[Math.floor(m / 60) % 24]!;
  const lunchEarliest = r.pick([11 * 60 + 30, 12 * 60, 12 * 60 + 30, 13 * 60, r.int(10 * 60, 15 * 60)]);
  const lunch = r.chance(0.2) ? null : { earliest: lunchEarliest, latest: lunchEarliest + r.pick([45, 60, 90, 120, 150]), minutes: r.pick([30, 45, 60]) };
  const input: ScheduleInput = { from, range, busy, items, energyAt, lunch };
  if (r.chance(0.5)) input.bufferMin = r.pick([0, 5, 10, 15]);
  if (r.chance(0.3)) input.maxBlockMin = r.pick([45, 60, 90, 120]);

  // Drawn after everything above, so the older fields of each seed's day stay as they were.
  // Habits: soft items with a window (sometimes before the day starts or after it ends), an ideal time, min..max.
  if (r.chance(0.45)) {
    const habits: ScheduleHabit[] = [];
    const n = r.int(1, 3);
    for (let i = 0; i < n; i++) {
      const earliest = r.chance(0.8) ? r.int(Math.max(0, start - 120), Math.min(MINUTES_PER_DAY - 15, end + 60)) : r.pick([6 * 60, 7 * 60, 18 * 60, 21 * 60]);
      const latest = Math.min(MINUTES_PER_DAY, earliest + r.pick([20, 30, 60, 90, 120, 180, 300]));
      const minMinutes = r.chance(0.15) ? r.int(5, 50) : r.pick([10, 15, 20, 30, 45]);
      const maxMinutes = minMinutes + r.pick([0, 0, 15, 30, 45, 60]);
      const h: ScheduleHabit = { key: `h${i}`, title: `habit ${i}`, habitId: `hid${i}`, earliest, latest, minMinutes, maxMinutes, energy: r.pick(ENERGIES), rank: r.chance(0.7) ? 19.5 : r.int(0, 40) };
      if (r.chance(0.7)) h.ideal = r.int(earliest, latest);
      habits.push(h);
    }
    input.habits = habits;
  }
  if (r.chance(0.35)) input.postMeetingBufferMin = r.pick([0, 5, 10, 15, 30]);
  // Working hours for work items: usually inside the day, sometimes a day off (null).
  if (r.chance(0.3)) {
    if (r.chance(0.2)) input.workHours = null;
    else {
      const ws = r.int(start, Math.max(start, end - 60));
      input.workHours = { start: ws, end: Math.min(end, ws + r.pick([60, 180, 300, 480, 600])) };
    }
  }
  return input;
}

/** The window a unit may use in the scheduler: [lo, hi) before its deadline (work hours for work items). */
function itemWindow(input: ScheduleInput, item: ScheduleItem, earliest: number): [number, number] {
  const wh = input.workHours;
  if (wh === undefined || !WORK_KINDS.has(item.kind)) return [earliest, input.range.end];
  if (wh === null) return [earliest, earliest];
  return [Math.max(earliest, snapUp(wh.start)), Math.min(input.range.end, wh.end)];
}

// ---------- Invariants ----------
const overlap = (a0: number, a1: number, b0: number, b1: number) => a0 < b1 && a1 > b0;

/** All the rules a timetable must satisfy. Returns human-readable violations (empty = OK). */
export function violations(input: ScheduleInput, r: ScheduleResult): string[] {
  const out: string[] = [];
  const buffer = input.bufferMin ?? 10;
  const maxBlock = input.maxBlockMin ?? 90;
  const earliest = Math.max(snapUp(input.from), snapUp(input.range.start));
  const fmt = (b: { start: number; end: number; title: string }) => `${b.title} [${b.start},${b.end})`;

  for (let i = 1; i < r.blocks.length; i++) if (r.blocks[i]!.start < r.blocks[i - 1]!.start) out.push("blocks not sorted by start");
  const post = Math.max(5, input.postMeetingBufferMin ?? 0);
  for (const b of r.blocks) {
    if (b.end <= b.start) out.push(`empty or negative block ${fmt(b)}`);
    if (b.kind !== "habit" && b.start < earliest) out.push(`${fmt(b)} starts before ${earliest} (from/range start)`);
    if (b.kind !== "habit" && b.end > input.range.end) out.push(`${fmt(b)} ends after range end ${input.range.end}`);
    if (!b.pinned) for (const [, z] of input.busy) if (overlap(b.start, b.end, z, z + post)) out.push(`${fmt(b)} inside the post-meeting buffer after ${z} (${post} min)`);
    // Work stays inside today's working hours (none on a day off).
    if (!b.pinned && input.workHours !== undefined && (b.kind === "priority" || b.kind === "due" || b.kind === "task")) {
      if (input.workHours === null) out.push(`${fmt(b)} is work on a day with no working hours`);
      else if (b.start < input.workHours.start || b.end > input.workHours.end) out.push(`${fmt(b)} outside working hours [${input.workHours.start},${input.workHours.end})`);
    }
    if (b.start % SLOT_MINUTES !== 0) out.push(`${fmt(b)} start off the 15-minute grid`);
    for (const [a, z] of input.busy) if (overlap(b.start, b.end, a - 5, z + 5)) out.push(`${fmt(b)} overlaps busy [${a},${z}) (+5 margin)`);
  }
  for (let i = 0; i < r.blocks.length; i++)
    for (let j = i + 1; j < r.blocks.length; j++) {
      const [x, y] = [r.blocks[i]!, r.blocks[j]!];
      if (x.start < y.end && y.start < x.end) out.push(`${fmt(x)} overlaps ${fmt(y)}`);
    }

  const lunches = r.blocks.filter((b) => b.kind === "lunch");
  if (lunches.length > 1) out.push("more than one lunch");
  for (const l of lunches) {
    if (!input.lunch) out.push("lunch without a lunch window");
    else {
      if (l.start < input.lunch.earliest || l.end > input.lunch.latest) out.push(`lunch ${fmt(l)} outside its window`);
      if (l.end - l.start !== input.lunch.minutes) out.push(`lunch ${fmt(l)} has the wrong length`);
    }
  }

  const byTitle = new Map<string, typeof r.blocks>();
  for (const b of r.blocks) if (b.kind !== "lunch") byTitle.set(b.title, [...(byTitle.get(b.title) ?? []), b]);

  // Habits: one block at most, inside its window and after "now", between min and max minutes; else skipped.
  for (const h of input.habits ?? []) {
    const blocks = byTitle.get(h.title) ?? [];
    const sk = (r.skipped ?? []).filter((x) => x.key === h.key);
    if (r.unscheduled.some((u) => u.key === h.key)) out.push(`habit ${h.key} reported as unscheduled (should be skipped)`);
    if (sk.length > 1) out.push(`habit ${h.key} skipped ${sk.length} times`);
    if (sk.length && blocks.length) out.push(`habit ${h.key} both skipped and placed`);
    const m = Math.min(h.minMinutes, h.maxMinutes);
    const gone = snapUp(Math.max(input.from, h.earliest)) + m > h.latest && snapUp(h.earliest) + m <= h.latest; // its window is over: left out
    if (!sk.length && !blocks.length && !gone) out.push(`habit ${h.key} silently dropped`);
    if (gone && (sk.length || blocks.length)) out.push(`habit ${h.key} with a window that's over still listed`);
    if (blocks.length > 1) out.push(`habit ${h.key} placed ${blocks.length} times`);
    for (const b of blocks) {
      if (b.kind !== "habit") out.push(`habit ${h.key} placed as ${b.kind}`);
      if (b.habitId !== h.habitId) out.push(`habit ${h.key} block lost its habitId`);
      if (b.start < h.earliest || b.end > h.latest) out.push(`habit ${fmt(b)} outside its window [${h.earliest},${h.latest})`);
      if (b.start < snapUp(input.from)) out.push(`habit ${fmt(b)} starts before now ${input.from}`);
      if (b.end - b.start < Math.min(h.minMinutes, h.maxMinutes) || b.end - b.start > h.maxMinutes) out.push(`habit ${fmt(b)} length outside ${h.minMinutes}..${h.maxMinutes}`);
      if (!b.why?.startsWith("habit")) out.push(`habit ${fmt(b)} why "${b.why}"`);
    }
  }
  for (const x of r.skipped ?? []) if (!(input.habits ?? []).some((h) => h.key === x.key)) out.push(`skipped lists unknown ${x.key}`);
  for (const b of r.blocks) if (b.kind === "habit" && !(input.habits ?? []).some((h) => h.title === b.title)) out.push(`habit block ${fmt(b)} for no habit`);
  for (const item of input.items) {
    const blocks = byTitle.get(item.title) ?? [];
    const un = r.unscheduled.filter((u) => u.key === item.key);
    if (un.length > 1) out.push(`${item.key} listed as unscheduled ${un.length} times`);
    if (un.length && blocks.length) out.push(`${item.key} both unscheduled and partly placed`);
    if (!un.length && !blocks.length) out.push(`${item.key} silently dropped`);
    if (!blocks.length) continue;
    const n = item.minutes <= maxBlock ? 1 : Math.ceil(item.minutes / maxBlock);
    if (blocks.length !== n) out.push(`${item.key}: ${blocks.length} parts placed, expected ${n}`);
    const total = blocks.reduce((s, b) => s + b.end - b.start, 0);
    if (total < item.minutes) out.push(`${item.key}: only ${total} of ${item.minutes} min placed`);
    if (total > snapUp(item.minutes) && n > 1) out.push(`${item.key}: split into ${total} min for a ${item.minutes}-min item`);
    if (n === 1 && total !== item.minutes) out.push(`${item.key}: block is ${total} min, item is ${item.minutes}`);
    if (n > 1) {
      blocks.forEach((b, i) => {
        if (b.part !== `${i + 1}/${n}`) out.push(`${item.key}: part labels out of order (${b.part} at position ${i + 1})`);
        if (b.end - b.start > maxBlock) out.push(`${item.key}: part ${fmt(b)} longer than ${maxBlock}`);
        if (i > 0 && b.start - blocks[i - 1]!.end < buffer) out.push(`${item.key}: parts ${i} and ${i + 1} closer than the ${buffer}-min buffer`);
      });
    }
    if (item.dueMinute !== undefined) for (const b of blocks) if (b.end > item.dueMinute) out.push(`${item.key}: ${fmt(b)} finishes after its deadline ${item.dueMinute}`);
  }
  for (const u of r.unscheduled) if (!input.items.some((i) => i.key === u.key)) out.push(`unscheduled lists unknown ${u.key}`);

  const planned = r.blocks.filter((b) => b.kind !== "lunch").reduce((s, b) => s + b.end - b.start, 0);
  if (r.plannedMinutes !== planned) out.push(`plannedMinutes ${r.plannedMinutes} ≠ sum of blocks ${planned}`);
  if (r.freeMinutes < 0) out.push(`negative freeMinutes ${r.freeMinutes}`);
  if (r.freeMinutes > Math.max(0, input.range.end - earliest)) out.push(`freeMinutes ${r.freeMinutes} exceeds the time left in the day`);

  // No wasted room: an unscheduled item must not fit into the *final* timetable either. Everything
  // placed after it only took more time, so if it fits now, the scheduler gave up on it wrongly.
  const taken: Span[] = [
    ...input.busy.map(([a, z]): Span => [a - 5, z + post]),
    ...r.blocks.map((b): Span => (b.kind === "lunch" ? [b.start, b.end] : [b.start - buffer, b.end + buffer])),
  ];
  const fits = (s: number, m: number) => !taken.some(([a, z]) => s < z && s + m > a);
  for (const u of r.unscheduled) {
    const item = input.items.find((i) => i.key === u.key)!;
    const n = item.minutes <= maxBlock ? 1 : Math.ceil(item.minutes / maxBlock);
    const parts = splitMinutes(item.minutes, n);
    const [lo, hi] = itemWindow(input, item, earliest);
    const limit = Math.min(hi, item.dueMinute ?? Infinity);
    // Earliest-fit is optimal for placing ordered parts into fixed free time.
    let cursor = lo;
    let ok = true;
    let pushed = 0;
    for (const m of parts) {
      let s = snapUp(cursor);
      while (s + m <= limit && !fits(s, m)) s += SLOT_MINUTES;
      if (s + m > limit) {
        ok = false;
        break;
      }
      taken.push([s - buffer, s + m + buffer]);
      pushed++;
      cursor = s + m + buffer;
    }
    taken.splice(taken.length - pushed, pushed);
    if (ok) out.push(`${item.key} (${item.minutes} min) reported unscheduled but fits in the final timetable`);
  }
  // Likewise a skipped habit must not fit (at its minimum) anywhere in its window in the final timetable.
  for (const x of r.skipped ?? []) {
    const h = (input.habits ?? []).find((y) => y.key === x.key);
    if (!h) continue;
    const m = Math.min(h.minMinutes, h.maxMinutes);
    for (let s = snapUp(Math.max(input.from, h.earliest)); s + m <= h.latest; s += SLOT_MINUTES)
      if (fits(s, m)) {
        out.push(`habit ${h.key} skipped but ${m} min fit at ${s}`);
        break;
      }
  }
  return out;
}

/** n grid-aligned parts that add up to the item's minutes (rounded up to the grid). */
export function splitMinutes(minutes: number, n: number): number[] {
  if (n === 1) return [minutes];
  const slots = Math.ceil(minutes / SLOT_MINUTES);
  return Array.from({ length: n }, (_, i) => (Math.floor(slots / n) + (i < slots % n ? 1 : 0)) * SLOT_MINUTES);
}

