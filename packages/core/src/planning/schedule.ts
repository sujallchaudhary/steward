/**
 * The day scheduler: fits the day's work into real free time. Pure and deterministic (no LLM):
 * the model decides *what* matters today; this decides *when*, the way a good assistant would:
 *  - hard work goes into the user's high-energy hours, easy work into the dips
 *  - deadlines today are respected; priorities go first and early
 *  - buffers between blocks, long work split into ≤90-minute stretches, a lunch break
 *  - whatever doesn't fit is reported, never silently dropped
 *  - blocks the user pinned to a time are fixed; everything else flows around them
 *
 * How (greedy with a safety net, in the spirit of Motion/Morgen/FluidCalendar's auto-schedulers):
 *  1. Pins, then lunch, are fixed. A deadline witness is packed earliest-deadline-first into what's left
 *     (`deadlineFeasibility`): every deadline it can pack is guaranteed to be met, because no later
 *     placement may make the remaining witness unpackable (the "guard").
 *  2. With a previous timetable and `keep`, still-valid blocks stay where they were (reflow only what slipped).
 *  3. Items are placed one at a time by dynamic least slack: a deadline whose slack (free minutes before it
 *     minus the work) has dropped under RELAXED_SLACK_MIN goes next; everything else goes by rank. Slack is
 *     recomputed after every placement, so a far deadline waits its turn (no grabbing prime time) but jumps
 *     the queue as soon as higher-ranked work starts to crowd it.
 *  4. Each item takes its best-scoring slot (energy fit, capped earliness, buffer, a small move penalty
 *     against its previous start). If nothing fits, bounded repair ejects up to 2 placed items with more
 *     slack (or no deadline), places the stuck one and reinserts them; accepted only if all fit again.
 *  5. A final pass retries what didn't fit (repairs can open room), so nothing that fits is left out.
 *
 * Habits are soft items: placed by rank like the rest (the service ranks them after priorities and
 * deadlines), near their ideal time inside their window, at max minutes if there's room, shrinking toward
 * min; under the same guard, so they never cost a guaranteed deadline, and never repaired for (a stuck
 * item may still move one). One that doesn't fit is reported in `skipped`, never as unscheduled; one
 * whose window has already gone by today is left out. With `workHours`, work items (WORK_KINDS) stay
 * inside them; learning and habits don't. `postMeetingBufferMin` keeps the minutes after each busy span free.
 */
import type { Energy } from "../db/schema.ts";
import { type DayRange, type Span, MINUTES_PER_DAY, SLOT_MINUTES, minuteToHHmm, snapUp } from "./slots.ts";
export type ScheduleKind = "priority" | "due" | "task" | "learning" | "habit" | "lunch" | "free";

export interface ScheduleItem {
  key: string;
  title: string;
  minutes: number;
  kind: Exclude<ScheduleKind, "lunch" | "free" | "habit">;
  /** How demanding the work is. */
  energy: Energy;
  /** Lower goes first. */
  rank: number;
  taskId?: string;
  learningItemId?: string;
  /** Minute of the day it must be finished by (a deadline today). */
  dueMinute?: number;
}

export interface ScheduleBlock {
  start: number;
  end: number;
  title: string;
  kind: ScheduleKind;
  energy: Energy;
  taskId?: string;
  learningItemId?: string;
  habitId?: string;
  /** "part 1/2" for split work. */
  part?: string;
  /** Pinned by the user: fixed in place. */
  pinned?: boolean;
  pinId?: string;
  /** Why it's here, from the dominant reasons: "peak energy · due 17:00 · 2 h slack", "pinned by you". */
  why?: string;
}

/**
 * A habit on a matching day: one block inside [earliest, latest], as close to `ideal` as fits, maxMinutes
 * if there's room, else shorter down to minMinutes; skipped (not unscheduled) when even that doesn't fit.
 */
export interface ScheduleHabit {
  key: string;
  title: string;
  habitId?: string;
  /** Window (minutes of the day); not bounded by `range` (evening habits sit after work). */
  earliest: number;
  latest: number;
  ideal?: number;
  minMinutes: number;
  maxMinutes: number;
  energy: Energy;
  /** Same scale as items' rank: lower goes first. */
  rank: number;
}

/** Work: with `workHours`, items of these kinds are placed only inside them. */
export const WORK_KINDS: ReadonlySet<ScheduleItem["kind"]> = new Set(["priority", "due", "task"]);

/** A block the user pinned to a time ("gym at 6", "keep 4–5pm free"). Never moved. */
export interface PinnedItem {
  id: string;
  title: string;
  start: number;
  minutes: number;
  /** A protected empty block. */
  keepFree?: boolean;
  /** The user's lunch: replaces the automatic lunch break. */
  lunch?: boolean;
  taskId?: string;
  learningItemId?: string;
  energy?: Energy;
}

/** A block from the last stored timetable (matched to items by task, learning item, else title). */
export type PreviousBlock = Pick<ScheduleBlock, "start" | "end" | "title" | "taskId" | "learningItemId" | "habitId" | "part" | "pinned" | "why"> & { kind?: ScheduleKind };

export interface PreviousSchedule {
  blocks: PreviousBlock[];
  /** Keep still-valid blocks exactly where they were and reflow only the rest (rebuilding after a slip). */
  keep?: boolean;
  /** Title of the block that slipped, for "moved: X slipped". */
  slipped?: string;
}

export interface ScheduleInput {
  /** Earliest start (minute of the day). */
  from: number;
  range: DayRange;
  /** Calendar events and anything else already taken. */
  busy: Span[];
  items: ScheduleItem[];
  /** The user's energy at a minute of the day. */
  energyAt: (minute: number) => Energy;
  bufferMin?: number;
  /** Longest single block; longer work is split. */
  maxBlockMin?: number;
  lunch?: { earliest: number; latest: number; minutes: number } | null;
  /** Fixed blocks; an item with the same task/learning item is placed here instead of being scheduled again. */
  pins?: PinnedItem[];
  /** The last timetable: a small penalty for moving work away from it, or (with `keep`) keep what's still valid. */
  previous?: PreviousSchedule;
  /** Soft recurring items for today (see ScheduleHabit). */
  habits?: ScheduleHabit[];
  /** Working hours for work items (WORK_KINDS), inside `range`; null = no work today; absent = all of `range`. */
  workHours?: { start: number; end: number } | null;
  /** Minutes kept free after each busy span (the margin after one is max(5, this)). */
  postMeetingBufferMin?: number;
}

export interface ScheduleResult {
  blocks: ScheduleBlock[];
  unscheduled: Array<{ key: string; title: string; minutes: number; reason: string }>;
  /** Habits that didn't fit (only present when there were habits that didn't). */
  skipped?: Array<{ key: string; title: string; habitId?: string; reason: string }>;
  /** Free minutes available after calendar events and lunch. */
  freeMinutes: number;
  plannedMinutes: number;
  /** E.g. a pin that overlaps a calendar event (allowed, but the user should know). */
  warnings: string[];
}

const FIT: Record<Energy, Record<Energy, number>> = {
  // item energy → slot energy → score: demanding work wants high-energy slots, easy work leaves them free.
  high: { high: 3, medium: 1, low: -2 },
  medium: { high: 1, medium: 2, low: 0 },
  low: { high: -1, medium: 1, low: 2 },
};

/** How much each kind of work prefers earlier slots (per hour): priorities early, due items just before their deadline. */
const EARLY: Record<ScheduleItem["kind"], number> = { priority: 0.5, due: 0.15, task: 0.2, learning: 0.1 };
/**
 * "Earlier is better" stops counting after this many hours, so a night owl's high-energy evening
 * can beat a low-energy morning (13 hours × 0.5 used to outweigh any energy fit).
 */
const EARLY_CAP_HOURS = 4;
/**
 * A deadline with at least this much slack waits its turn by rank, so "due tonight" doesn't grab prime
 * time; once higher-ranked work eats its slack below this, it goes next. (Two 90-minute blocks of margin.)
 */
const RELAXED_SLACK_MIN = 180;
/** Moving a block away from its previous start costs a little (stability), up to MOVE_BASE + MOVE_PER_HOUR × MOVE_CAP_HOURS = 1. */
const MOVE_BASE = 0.25;
const MOVE_PER_HOUR = 0.3;
const MOVE_CAP_HOURS = 2.5;
/** Bounded repair: at most this many eject-and-reinsert attempts per stuck item (singles, then pairs). */
const MAX_REPAIR_ATTEMPTS = 16;
/** Guard re-packs of the deadline witness per placement attempt; after that only slots that leave it untouched count. */
const MAX_GUARD_REPACKS = 6;

const free = (taken: Span[], start: number, minutes: number) => !taken.some(([a, b]) => start < b && start + minutes > a);
const overlaps = (a: Span, b: Span) => a[0] < b[1] && a[1] > b[0];

/** Near-equal stretches of at most `max` minutes on the grid that add up to the work (no tiny leftover). */
export function splitMinutes(minutes: number, max: number): number[] {
  if (minutes <= max) return [minutes];
  const n = Math.ceil(minutes / max);
  const slots = Math.ceil(minutes / SLOT_MINUTES);
  return Array.from({ length: n }, (_, i) => (Math.floor(slots / n) + (i < slots % n ? 1 : 0)) * SLOT_MINUTES);
}

/**
 * Earliest grid-aligned placement of ordered parts (buffer between them) inside [from, limit), avoiding
 * `taken`. Earliest-fit is optimal for ordered parts in fixed free time: it finds room whenever there is any.
 */
function earliestFit(taken: Span[], parts: number[], from: number, limit: number, buffer: number): Span[] | null {
  const out: Span[] = [];
  let cursor = from;
  for (let p = 0; p < parts.length; p++) {
    const m = parts[p]!;
    const rest = parts.slice(p + 1).reduce((n, q) => n + q + buffer, 0);
    let s = snapUp(cursor);
    while (s + m + rest <= limit && !free(taken, s, m)) s += SLOT_MINUTES;
    if (s + m + rest > limit) return null;
    out.push([s, s + m]);
    cursor = s + m + buffer;
  }
  return out;
}

const padded = (spans: Span[], buffer: number): Span[] => spans.map(([a, b]) => [a - buffer, b + buffer]);

/** Merged, sorted free spans of [from, end) outside `taken`. */
function freeSpans(taken: Span[], from: number, end: number): Span[] {
  const sorted = taken.filter(([a, b]) => b > from && a < end && b > a).sort((x, y) => x[0] - y[0]);
  const out: Span[] = [];
  let cursor = from;
  for (const [a, b] of sorted) {
    if (a > cursor) out.push([cursor, Math.min(a, end)]);
    cursor = Math.max(cursor, b);
    if (cursor >= end) break;
  }
  if (cursor < end) out.push([cursor, end]);
  return out;
}

const minutesIn = (spans: Span[], from: number, to: number) => spans.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0);

// ---------- Feasibility (pure; reused for deadline-risk warnings) ----------

export interface DeadlineJob {
  key: string;
  minutes: number;
  /** Must be finished by this minute (any consistent clock: minute of the day, or minutes since a week start). */
  due: number;
  /** Tie-break between equal deadlines: lower first. */
  rank?: number;
  /** Can't start before this (e.g. working hours start); default `from`. */
  release?: number;
}

export interface FeasibilityOptions {
  /** Earliest start ("now"). */
  from: number;
  /** Time the work may use, [start, end) spans on the same clock as `due`. */
  free: Span[];
  /** Break kept between placed blocks (default 10). */
  bufferMin?: number;
  /** Longest single block; longer work is split as the scheduler splits it (default 90). */
  maxBlockMin?: number;
}

export interface DeadlineCheck {
  key: string;
  due: number;
  minutes: number;
  /** This job's minutes plus every earlier-or-equal deadline's, in deadline order. */
  demandBefore: number;
  /** Free minutes between `from` (or the job's release) and the deadline. */
  capacityBefore: number;
  /** capacityBefore − demandBefore: negative means the deadlines up to here can't all be met. */
  slack: number;
  /** Packed earliest-deadline-first onto the grid with buffers: a concrete way to meet it. */
  fits: boolean;
  /** Where it was packed (empty when it doesn't fit). */
  blocks: Span[];
}

export interface Feasibility {
  /** Every deadline can be met (the packing found room for all of them). */
  feasible: boolean;
  /** In deadline order (due, rank, key). */
  jobs: DeadlineCheck[];
  /** Keys of jobs that can't be met. */
  late: string[];
}

/**
 * Can every deadline be met in the free time? Capacity in deadline order (minutes due by each deadline vs
 * free minutes before it), plus a concrete earliest-deadline-first packing on the 15-minute grid with
 * buffers and split blocks, which also catches time that's free but too fragmented. A job that can't be
 * packed is skipped and leaves no trace, so one impossible deadline doesn't doom the rest.
 * `buildDaySchedule` guarantees every job this packs; it's sound, not complete (EDF can miss an exotic order).
 */
export function deadlineFeasibility(jobs: DeadlineJob[], opts: FeasibilityOptions): Feasibility {
  const buffer = opts.bufferMin ?? 10;
  const maxBlock = opts.maxBlockMin ?? 90;
  const freeSorted = [...opts.free].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  // The packer works on taken time: everything outside the free spans.
  const taken: Span[] = [];
  let cursor = -Infinity;
  for (const [a, b] of freeSorted) {
    if (a > cursor) taken.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  taken.push([cursor, Infinity]);
  const merged = freeSpans(taken, opts.from, Math.max(opts.from, ...jobs.map((j) => j.due)));
  const ordered = [...jobs].sort((a, b) => a.due - b.due || (a.rank ?? 0) - (b.rank ?? 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  let demand = 0;
  const out: DeadlineCheck[] = [];
  for (const j of ordered) {
    demand += j.minutes;
    const start = Math.max(opts.from, j.release ?? -Infinity);
    const capacity = minutesIn(merged, start, j.due);
    const blocks = j.minutes > 0 ? earliestFit(taken, splitMinutes(j.minutes, maxBlock), snapUp(start), j.due, buffer) : [];
    if (blocks) taken.push(...padded(blocks, buffer));
    out.push({ key: j.key, due: j.due, minutes: j.minutes, demandBefore: demand, capacityBefore: capacity, slack: capacity - demand, fits: !!blocks, blocks: blocks ?? [] });
  }
  const late = out.filter((j) => !j.fits).map((j) => j.key);
  return { feasible: late.length === 0, jobs: out, late };
}

// ---------- The day ----------

/** An item or a habit as the day schedules it, with the window it may use. */
interface Unit {
  key: string;
  title: string;
  /** The work (a habit: its max minutes). */
  minutes: number;
  kind: ScheduleItem["kind"] | "habit";
  energy: Energy;
  rank: number;
  taskId?: string;
  learningItemId?: string;
  dueMinute?: number;
  /** Set for habits (min/max normalised). */
  habit?: ScheduleHabit;
  /** Earliest start and latest end it may use (the day, working hours, a habit's window), before any deadline. */
  lo: number;
  hi: number;
}

interface Day {
  from: number;
  end: number;
  buffer: number;
  maxBlock: number;
  /** Calendar margins, pins and lunch: what work can't use. */
  baseTaken: Span[];
  fixed: ScheduleBlock[];
  warnings: string[];
  pinnedItem: (i: ScheduleItem) => PinnedItem | undefined;
  /** Items left to schedule (not placed by a pin), then habits. */
  items: Unit[];
}

function prepareDay(input: ScheduleInput): Day {
  const buffer = input.bufferMin ?? 10;
  const maxBlock = input.maxBlockMin ?? 90;
  const from = snapUp(Math.max(input.from, input.range.start));
  const end = input.range.end;
  // Calendar events keep a small margin (and the post-meeting buffer after them); placed work keeps the buffer around it.
  const after = Math.max(5, input.postMeetingBufferMin ?? 0);
  const taken: Span[] = input.busy.map(([a, b]) => [a - 5, b + after] as Span);
  const fixed: ScheduleBlock[] = [];
  const warnings: string[] = [];
  const span = (a: number, b: number) => `${minuteToHHmm(a)}–${minuteToHHmm(b)}`;

  // Pins first: the user fixed these. A pinned task keeps its plan kind (priority, due…) and isn't scheduled twice.
  const pins = [...(input.pins ?? [])].sort((a, b) => a.start - b.start);
  const pinnedItem = (i: ScheduleItem) => pins.find((p) => !p.keepFree && ((p.taskId && p.taskId === i.taskId) || (p.learningItemId && p.learningItemId === i.learningItemId)));
  for (const [n, p] of pins.entries()) {
    const pEnd = p.start + p.minutes;
    const match = input.items.find((i) => pinnedItem(i) === p);
    fixed.push({
      start: p.start,
      end: pEnd,
      title: p.title,
      kind: p.keepFree ? "free" : p.lunch ? "lunch" : (match?.kind ?? "task"),
      energy: p.keepFree || p.lunch ? "low" : (match?.energy ?? p.energy ?? "medium"),
      ...(p.taskId && !p.keepFree && { taskId: p.taskId }),
      ...(p.learningItemId && !p.keepFree && { learningItemId: p.learningItemId }),
      pinned: true,
      pinId: p.id,
      why: p.keepFree ? "kept free by you" : "pinned by you",
    });
    taken.push([p.start - buffer, pEnd + buffer]);
    const event = input.busy.find(([a, b]) => p.start < b && pEnd > a);
    if (event) warnings.push(`"${p.title}" (${span(p.start, pEnd)}) overlaps a calendar event (${span(event[0], event[1])})`);
    const other = pins.slice(0, n).find((q) => p.start < q.start + q.minutes && pEnd > q.start);
    if (other) warnings.push(`"${p.title}" (${span(p.start, pEnd)}) overlaps the pinned "${other.title}"`);
  }

  // Lunch next, as a person would protect it: the earliest free stretch in the lunch window.
  if (input.lunch && !pins.some((p) => p.lunch) && end > input.lunch.earliest && from < input.lunch.latest) {
    const latest = Math.min(input.lunch.latest, end);
    for (let s = snapUp(Math.max(from, input.lunch.earliest)); s + input.lunch.minutes <= latest; s += SLOT_MINUTES) {
      if (free(taken, s, input.lunch.minutes)) {
        fixed.push({ start: s, end: s + input.lunch.minutes, title: "Lunch", kind: "lunch", energy: "low" });
        taken.push([s, s + input.lunch.minutes]);
        break;
      }
    }
  }

  // Each item's window: the day, or working hours for work (none on a day off); a habit's own window.
  const wh = input.workHours;
  const unit = (i: ScheduleItem): Unit =>
    wh !== undefined && WORK_KINDS.has(i.kind) ? { ...i, lo: wh ? Math.max(from, snapUp(wh.start)) : from, hi: wh ? Math.min(end, wh.end) : from } : { ...i, lo: from, hi: end };
  const habitUnit = (h: ScheduleHabit): Unit => {
    const max = Math.max(1, Math.round(h.maxMinutes));
    const habit = { ...h, maxMinutes: max, minMinutes: Math.max(1, Math.min(Math.round(h.minMinutes), max)) };
    return { key: h.key, title: h.title, minutes: max, kind: "habit", energy: h.energy, rank: h.rank, habit, lo: snapUp(Math.max(input.from, h.earliest)), hi: Math.min(h.latest, MINUTES_PER_DAY) };
  };
  // A habit whose window has already gone by today is past, not skipped: it's left out.
  const past = (u: Unit) => snapUp(u.lo) + u.habit!.minMinutes > u.hi && snapUp(u.habit!.earliest) + u.habit!.minMinutes <= u.hi;
  const items = [...input.items.filter((i) => !pinnedItem(i)).map(unit), ...(input.habits ?? []).map(habitUnit).filter((u) => !past(u))];
  return { from, end, buffer, maxBlock, baseTaken: taken, fixed, warnings, pinnedItem, items };
}

/** Latest end for a unit: its window, capped by its deadline. */
const limitOf = (u: Unit) => Math.min(u.hi, u.dueMinute ?? Infinity);

/** Deadline jobs of a day for `deadlineFeasibility` (items not placed by a pin, deadlines capped at the end of their window). */
function dayJobs(day: Day): DeadlineJob[] {
  return day.items.filter((i) => i.dueMinute !== undefined).map((i) => ({ key: i.key, minutes: i.minutes, due: limitOf(i), rank: i.rank, release: i.lo }));
}

/**
 * Whether every deadline in a day's input can be met after calendar events, pins and lunch, exactly as
 * `buildDaySchedule` sees the day. When it's feasible, the timetable meets every deadline.
 */
export function dayFeasibility(input: ScheduleInput): Feasibility {
  const day = prepareDay(input);
  return deadlineFeasibility(dayJobs(day), { from: day.from, free: freeSpans(day.baseTaken, day.from, day.end), bufferMin: day.buffer, maxBlockMin: day.maxBlock });
}

interface Placed {
  item: Unit;
  spans: Span[];
  /** Kept exactly where the previous timetable had it. */
  kept?: boolean;
  /** Moved by a repair to make room for this title. */
  madeRoomFor?: string;
}

interface State {
  placed: Map<string, Placed>;
  /** Where each not-yet-placed guaranteed deadline item can still go (keeps them all packable). */
  witness: Map<string, Span[]>;
}

const cmpKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Build the day's timetable. With a previous timetable (and no `keep`): if keeping it exactly as it was
 * still works (every block valid, nothing new fits), it's kept, so rebuilding with unchanged input gives an
 * identical plan; otherwise it's rebuilt with a small penalty for moving work away from where it was.
 */
export function buildDaySchedule(input: ScheduleInput): ScheduleResult {
  const prev = input.previous;
  if (!prev?.blocks.length || prev.keep) return schedule(input);
  const kept = schedule({ ...input, previous: { ...prev, keep: true } });
  const work = (bs: PreviousBlock[]) =>
    bs
      .filter((b) => !b.pinned && b.kind !== "lunch" && b.kind !== "free")
      .map((b) => `${b.start}-${b.end}-${b.title}-${b.part ?? ""}`)
      .join("|");
  return work(kept.blocks) === work(prev.blocks) ? kept : schedule(input);
}

function schedule(input: ScheduleInput): ScheduleResult {
  const day = prepareDay(input);
  const { from, end, buffer, maxBlock, baseTaken } = day;
  const freeMinutes = minutesIn(freeSpans(baseTaken, from, end), from, end);
  const byKey = new Map(day.items.map((i) => [i.key, i]));

  // The deadline witness: every deadline it packs is guaranteed (see `guard`).
  const feas = deadlineFeasibility(dayJobs(day), { from, free: freeSpans(baseTaken, from, end), bufferMin: buffer, maxBlockMin: maxBlock });
  const state: State = { placed: new Map(), witness: new Map(feas.jobs.filter((j) => j.fits && j.blocks.length).map((j) => [j.key, j.blocks])) };
  const witnessOrder = feas.jobs.map((j) => j.key);

  const takenNow = (s: State): Span[] => {
    const out = [...baseTaken];
    for (const p of s.placed.values()) out.push(...padded(p.spans, buffer));
    return out;
  };

  // Previous timetable: each item's previous part starts (only when the split still matches).
  const identity = (x: { taskId?: string; learningItemId?: string; habitId?: string; title: string }) =>
    x.taskId ? `t:${x.taskId}` : x.learningItemId ? `l:${x.learningItemId}` : x.habitId ? `h:${x.habitId}` : `title:${x.title}`;
  const prevBlocks = new Map<string, PreviousBlock[]>();
  for (const b of input.previous?.blocks ?? []) prevBlocks.set(identity(b), [...(prevBlocks.get(identity(b)) ?? []), b]);
  const previousOf = (item: Unit): PreviousBlock[] | undefined => {
    const prev = [...(prevBlocks.get(identity({ ...item, ...(item.habit?.habitId && { habitId: item.habit.habitId }) })) ?? [])].sort((a, b) => a.start - b.start);
    return prev.length && prev.length === (item.habit ? 1 : splitMinutes(item.minutes, maxBlock).length) ? prev : undefined;
  };

  /** Free time left in the current state. */
  const freeNow = (s: State) => freeSpans(takenNow(s), from, end);
  /** Slack: free minutes before the deadline minus the work (and the breaks between its parts); ∞ without one. */
  const slackOf = (s: State, item: Unit, spans = freeNow(s)) => {
    if (item.dueMinute === undefined) return Infinity;
    const parts = splitMinutes(item.minutes, maxBlock);
    return minutesIn(spans, item.lo, limitOf(item)) - item.minutes - (parts.length - 1) * buffer;
  };

  /**
   * Can the remaining guaranteed deadlines still be packed if `spans` are taken too? Returns the (possibly
   * re-packed) witness, or null. Untouched witness blocks pass instantly; otherwise re-pack earliest-deadline-first.
   */
  const guard = (witness: Map<string, Span[]>, self: string, taken: Span[], spans: Span[], budget: { repacks: number }): Map<string, Span[]> | null => {
    const pad = padded(spans, buffer);
    let clash = false;
    for (const [k, w] of witness) if (k !== self && w.some((b) => pad.some((p) => overlaps(b, p)))) clash = true;
    if (!clash) return witness;
    if (budget.repacks <= 0) return null;
    budget.repacks--;
    const t = [...taken, ...pad];
    const next = new Map<string, Span[]>();
    for (const k of witnessOrder) {
      if (k === self || !witness.has(k)) continue;
      const item = byKey.get(k)!;
      const fit = earliestFit(t, splitMinutes(item.minutes, maxBlock), item.lo, limitOf(item), buffer);
      if (!fit) return null;
      next.set(k, fit);
      t.push(...padded(fit, buffer));
    }
    return next;
  };

  const fitOver = (energy: Energy, start: number, minutes: number) => {
    // The average fit over its 15-minute slots (judging only the midpoint let a block straddle a dip).
    let sum = 0;
    let n = 0;
    for (let m = start; m < start + minutes; m += SLOT_MINUTES, n++) sum += FIT[energy][input.energyAt(m)];
    return n ? sum / n : 0;
  };
  const movePenalty = (prevStart: number | undefined, s: number) =>
    prevStart === undefined || prevStart === s ? 0 : MOVE_BASE + MOVE_PER_HOUR * Math.min(Math.abs(s - prevStart) / 60, MOVE_CAP_HOURS);

  /**
   * A habit: one block in its window. Longer beats nearer (15 minutes shorter costs as much as 30 minutes
   * from the ideal time), energy fit and breathing room break ties, then a small move penalty, then earlier.
   */
  const findHabitPlacement = (s: State, item: Unit, h: ScheduleHabit): { spans: Span[]; witness: Map<string, Span[]> } | null => {
    const base = takenNow(s);
    const prevStart = previousOf(item)?.[0]?.start;
    const lengths: number[] = [];
    for (let m = h.maxMinutes; m > h.minMinutes; m -= SLOT_MINUTES) lengths.push(m);
    lengths.push(h.minMinutes);
    const candidates: Array<{ start: number; minutes: number; score: number }> = [];
    for (const m of lengths)
      for (let st = snapUp(item.lo); st + m <= item.hi; st += SLOT_MINUTES) {
        if (!free(base, st, m)) continue;
        const roomy = free(base, st - buffer, m + 2 * buffer);
        const drift = h.ideal === undefined ? 0 : Math.abs(st - h.ideal);
        const moved = prevStart === undefined || prevStart === st ? 0 : 10 + Math.min(Math.abs(st - prevStart), 150) / 6;
        candidates.push({ start: st, minutes: m, score: m - drift / 2 + 5 * fitOver(h.energy, st, m) - (roomy ? 0 : 20) - moved });
      }
    candidates.sort((a, b) => b.score - a.score || a.start - b.start || b.minutes - a.minutes);
    const budget = { repacks: MAX_GUARD_REPACKS };
    for (const c of candidates) {
      const span: Span = [c.start, c.start + c.minutes];
      const w = guard(s.witness, item.key, base, [span], budget);
      if (w) return { spans: [span], witness: w };
    }
    return null;
  };

  /** Best placement for an item in state `s` (scored, guarded), or null. Commits nothing. */
  const findPlacement = (s: State, item: Unit): { spans: Span[]; witness: Map<string, Span[]> } | null => {
    if (item.habit) return findHabitPlacement(s, item, item.habit);
    const kind = item.kind as ScheduleItem["kind"];
    const parts = splitMinutes(item.minutes, maxBlock);
    const prev = previousOf(item);
    const base = takenNow(s);
    const limit = limitOf(item);
    const attempt = (earliestFirst: boolean) => {
      const taken = [...base];
      const spans: Span[] = [];
      let witness = s.witness;
      const budget = { repacks: MAX_GUARD_REPACKS };
      for (let p = 0; p < parts.length; p++) {
        const m = parts[p]!;
        // Leave room after this part for the parts still to come.
        const rest = parts.slice(p + 1).reduce((n, q) => n + q + buffer, 0);
        const earliest = spans.length ? spans.at(-1)![1] + buffer : item.lo;
        const candidates: Array<{ start: number; score: number }> = [];
        for (let st = snapUp(earliest); st + m + rest <= limit; st += SLOT_MINUTES) {
          if (!free(taken, st, m)) continue;
          const roomy = free(taken, st - buffer, m + 2 * buffer);
          const score =
            fitOver(item.energy, st, m) -
            Math.min((st - from) / 60, EARLY_CAP_HOURS) * EARLY[kind] -
            (roomy ? 0 : 1.5) - // back-to-back with no breathing room is a last resort
            movePenalty(prev?.[p]?.start, st);
          candidates.push({ start: st, score });
        }
        if (!earliestFirst) candidates.sort((a, b) => b.score - a.score || a.start - b.start);
        let chosen: Span | null = null;
        for (const c of candidates) {
          const span: Span = [c.start, c.start + m];
          const w = guard(witness, item.key, taken, [span], budget);
          if (!w) continue;
          witness = w;
          chosen = span;
          break;
        }
        if (!chosen) return { ok: false as const, placedParts: spans.length };
        spans.push(chosen);
        taken.push(...padded([chosen], buffer));
      }
      return { ok: true as const, spans, witness };
    };
    const first = attempt(false);
    if (first.ok) return { spans: first.spans, witness: first.witness };
    // An early part took the room a later part needed: retry earliest-first, which finds room whenever there is any.
    if (first.placedParts > 0) {
      const second = attempt(true);
      if (second.ok) return { spans: second.spans, witness: second.witness };
    }
    // A guaranteed deadline always has its witness slot: it was kept clear of everything placed since.
    const w = s.witness.get(item.key);
    if (w) return { spans: w, witness: s.witness };
    return null;
  };

  const commit = (s: State, item: Unit, found: { spans: Span[]; witness: Map<string, Span[]> }, extra: Partial<Placed> = {}) => {
    s.placed.set(item.key, { item, spans: found.spans, ...extra });
    s.witness = new Map(found.witness);
    s.witness.delete(item.key);
  };
  const clone = (s: State): State => ({ placed: new Map(s.placed), witness: s.witness });

  /**
   * Bounded repair for a stuck item: eject 1, then 2, placed items with more slack (or no deadline),
   * place the stuck one, reinsert the ejected (least slack first). Accepted only if everything fits again
   * (placements always meet their deadlines and keep the guaranteed ones packable). Deterministic order:
   * least important (highest rank, then key) ejected first.
   */
  const repair = (s: State, item: Unit): State | null => {
    const mySlack = slackOf(s, item);
    const window: Span = [item.lo, limitOf(item)];
    const freeInWindow = minutesIn(freeSpans(takenNow(s), from, window[1]), window[0], window[1]);
    const eligible = [...s.placed.values()]
      .filter((p) => {
        if (!p.spans.some((sp) => overlaps(sp, window))) return false; // ejecting it frees nothing useful
        if (p.item.dueMinute === undefined) return true;
        if (item.dueMinute === undefined) return false;
        return slackOf({ ...s, placed: new Map([...s.placed].filter(([k]) => k !== p.item.key)) }, p.item) > mySlack;
      })
      .sort((a, b) => b.item.rank - a.item.rank || cmpKey(a.item.key, b.item.key));
    const sets: Placed[][] = [...eligible.map((e) => [e])];
    for (let i = 0; i < eligible.length; i++) for (let j = i + 1; j < eligible.length; j++) sets.push([eligible[i]!, eligible[j]!]);
    let attempts = 0;
    for (const set of sets) {
      // Can't possibly fit: ejecting frees at most its own blocks and buffers.
      const freed = set.reduce((n, p) => n + p.spans.reduce((m, [a, b]) => m + Math.max(0, Math.min(b, window[1]) - Math.max(a, window[0])) + 2 * buffer, 0), 0);
      if (freeInWindow + freed < item.minutes) continue;
      if (++attempts > MAX_REPAIR_ATTEMPTS) break;
      const t = clone(s);
      for (const p of set) t.placed.delete(p.item.key);
      const mine = findPlacement(t, item);
      if (!mine) continue;
      commit(t, item, mine);
      const back = [...set].sort((a, b) => slackOf(t, a.item) - slackOf(t, b.item) || a.item.rank - b.item.rank || cmpKey(a.item.key, b.item.key));
      let ok = true;
      for (const p of back) {
        const f = findPlacement(t, p.item);
        if (!f) {
          ok = false;
          break;
        }
        const same = f.spans.length === p.spans.length && f.spans.every((sp, i) => sp[0] === p.spans[i]![0]);
        commit(t, p.item, f, same ? { kept: p.kept, madeRoomFor: p.madeRoomFor } : { madeRoomFor: item.title });
      }
      if (ok) return t;
    }
    return null;
  };

  let s = state;
  const pending = new Set(day.items.map((i) => i.key));

  // Keep what's still valid where it was (after a slip, only the rest reflows).
  if (input.previous?.keep) {
    const anchors = day.items
      .map((item) => ({ item, prev: previousOf(item) }))
      .filter((a): a is { item: Unit; prev: PreviousBlock[] } => !!a.prev)
      .sort((a, b) => a.prev[0]!.start - b.prev[0]!.start || cmpKey(a.item.key, b.item.key));
    for (const { item, prev } of anchors) {
      const parts = splitMinutes(item.minutes, maxBlock);
      const spans: Span[] = prev.map((b) => [b.start, b.end]);
      const taken = takenNow(s);
      // A habit keeps any length it may have; work keeps its exact split.
      const length = (len: number, i: number) => (item.habit ? len >= item.habit.minMinutes && len <= item.habit.maxMinutes : len === parts[i]);
      const valid =
        spans.every(([a, b], i) => length(b - a, i) && a % SLOT_MINUTES === 0 && a >= item.lo && b <= limitOf(item) && free(taken, a, b - a)) &&
        spans.every((sp, i) => i === 0 || sp[0] - spans[i - 1]![1] >= buffer);
      if (!valid) continue;
      const w = guard(s.witness, item.key, taken, spans, { repacks: MAX_GUARD_REPACKS });
      if (!w) continue;
      commit(s, item, { spans, witness: w }, { kept: true });
      pending.delete(item.key);
    }
  }

  const failed: Unit[] = [];
  while (pending.size) {
    // Dynamic least slack: tight deadlines first (by slack), everything else by rank; ties by rank, then key.
    let next: { item: Unit; urgent: boolean; slack: number } | null = null;
    const spans = freeNow(s);
    for (const key of pending) {
      const item = byKey.get(key)!;
      const slack = slackOf(s, item, spans);
      const urgent = slack < RELAXED_SLACK_MIN;
      const better =
        !next ||
        (urgent !== next.urgent ? urgent : urgent && slack !== next.slack ? slack < next.slack : item.rank !== next.item.rank ? item.rank < next.item.rank : cmpKey(item.key, next.item.key) < 0);
      if (better) next = { item, urgent, slack };
    }
    const item = next!.item;
    pending.delete(item.key);
    const found = findPlacement(s, item);
    if (found) {
      commit(s, item, found);
      continue;
    }
    // A habit that doesn't fit is skipped quietly; it never pushes work around to make room.
    const repaired = item.habit ? null : repair(s, item);
    if (repaired) s = repaired;
    else failed.push(item);
  }

  // Repairs may have opened room for something that didn't fit earlier.
  const unscheduled: ScheduleResult["unscheduled"] = [];
  const skipped: NonNullable<ScheduleResult["skipped"]> = [];
  const span = (a: number, b: number) => `${minuteToHHmm(a)}–${minuteToHHmm(b)}`;
  for (const item of failed) {
    const found = findPlacement(s, item);
    if (found) commit(s, item, found);
    else if (item.habit) {
      const h = item.habit;
      skipped.push({
        key: item.key,
        title: item.title,
        ...(h.habitId && { habitId: h.habitId }),
        reason: snapUp(item.lo) + h.minMinutes > item.hi ? `its window ${span(h.earliest, h.latest)} is shorter than ${h.minMinutes} min` : `no free ${h.minMinutes} min in ${span(h.earliest, h.latest)}`,
      });
    } else {
      const hours = input.workHours;
      const work = hours !== undefined && WORK_KINDS.has(item.kind as ScheduleItem["kind"]);
      unscheduled.push({
        key: item.key,
        title: item.title,
        minutes: item.minutes,
        reason:
          work && !hours
            ? "no working hours today"
            : item.dueMinute !== undefined
              ? `no free ${item.minutes} min before ${minuteToHHmm(item.dueMinute)}${work ? " in working hours" : ""}`
              : work
                ? `no free ${Math.min(item.minutes, maxBlock)} min in working hours (${span(hours!.start, hours!.end)})`
                : `no free ${Math.min(item.minutes, maxBlock)} min left today`,
      });
    }
  }

  const blocks: ScheduleBlock[] = [...day.fixed];
  for (const p of s.placed.values()) {
    const n = p.spans.length;
    const prev = previousOf(p.item);
    p.spans.forEach(([a, b], i) => {
      const why = (p.kept && prev?.[i]?.why) || (p.item.habit ? explainHabit(p, p.item.habit, a, b) : explain(p, a, b, i === n - 1, prev?.[i]?.start));
      blocks.push({
        start: a,
        end: b,
        title: p.item.title,
        kind: p.item.kind,
        energy: p.item.energy,
        ...(p.item.taskId && { taskId: p.item.taskId }),
        ...(p.item.learningItemId && { learningItemId: p.item.learningItemId }),
        ...(p.item.habit?.habitId && { habitId: p.item.habit.habitId }),
        ...(n > 1 && { part: `${i + 1}/${n}` }),
        ...(why && { why }),
      });
    });
  }

  /** "habit · ideal 07:00", "habit · ideal 07:00 · 20 of 30 min", "habit · moved to fit X". */
  function explainHabit(p: Placed, h: ScheduleHabit, a: number, b: number): string {
    const reasons = ["habit"];
    if (p.madeRoomFor) reasons.push(`moved to fit ${p.madeRoomFor}`);
    reasons.push(h.ideal !== undefined ? `ideal ${minuteToHHmm(h.ideal)}` : `window ${span(h.earliest, h.latest)}`);
    if (b - a < h.maxMinutes) reasons.push(`${b - a} of ${h.maxMinutes} min`);
    return reasons.slice(0, 3).join(" · ");
  }

  function explain(p: Placed, a: number, b: number, last: boolean, prevStart: number | undefined): string {
    const reasons: string[] = [];
    const prevSlipped = input.previous?.slipped;
    if (p.madeRoomFor) reasons.push(`moved to fit ${p.madeRoomFor}`);
    else if (prevStart !== undefined && prevStart !== a && !p.kept) {
      if (prevSlipped === p.item.title) reasons.push(`slipped from ${minuteToHHmm(prevStart)}`);
      else if (input.previous?.keep && prevSlipped) reasons.push(`moved: ${prevSlipped} slipped`);
      else if (prevStart < from) reasons.push(`was ${minuteToHHmm(prevStart)}`);
      else reasons.push(`moved from ${minuteToHHmm(prevStart)}`);
    }
    const levels: Energy[] = [];
    for (let m = a; m < b; m += SLOT_MINUTES) levels.push(input.energyAt(m));
    const all = (e: Energy) => levels.length > 0 && levels.every((l) => l === e);
    if (p.item.energy === "high" && all("high")) reasons.push("peak energy");
    else if (p.item.energy === "low" && all("low")) reasons.push("easy work in a dip");
    else if (p.item.energy === "medium" && levels.every((l) => l !== "low")) reasons.push("steady energy");
    if (p.item.dueMinute !== undefined) {
      reasons.push(`due ${minuteToHHmm(p.item.dueMinute)}`);
      if (last) reasons.push(`${duration(p.item.dueMinute - b)} slack`);
    } else if (p.item.kind === "priority") reasons.push(p.item.rank === 0 ? "top priority" : `priority ${p.item.rank + 1}`);
    return reasons.slice(0, 3).join(" · ");
  }

  blocks.sort((x, y) => x.start - y.start);
  const order = new Map(day.items.map((i, n) => [i.key, n]));
  unscheduled.sort((x, y) => order.get(x.key)! - order.get(y.key)!); // as listed in the plan
  skipped.sort((x, y) => order.get(x.key)! - order.get(y.key)!);
  return {
    blocks,
    unscheduled,
    ...(skipped.length > 0 && { skipped }),
    freeMinutes,
    plannedMinutes: blocks.filter((x) => x.kind !== "lunch" && x.kind !== "free").reduce((n, x) => n + (x.end - x.start), 0),
    warnings: day.warnings,
  };
}

/** "45 min", "2 h", "2 h 30". */
function duration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}` : `${m / 60} h`;
}

/** A compact timetable for chat: "09:30–11:00 Write the proposal". */
export function renderSchedule(r: Pick<ScheduleResult, "blocks" | "unscheduled" | "skipped">, from = 0): string {
  const lines = r.blocks
    .filter((b) => b.end > from)
    .map((b) => `${minuteToHHmm(b.start)}–${minuteToHHmm(b.end)} ${b.kind === "lunch" ? (b.pinned ? b.title : "Lunch") : b.kind === "free" ? `Keep free${b.title && b.title !== "Keep free" ? `: ${b.title}` : ""}` : b.title}${b.part ? ` (part ${b.part})` : ""}${b.kind === "habit" ? " (habit)" : ""}${b.pinned ? " (pinned)" : ""}`);
  if (r.unscheduled.length) lines.push(`Doesn't fit today: ${r.unscheduled.map((u) => u.title).join("; ")}`);
  if (r.skipped?.length) lines.push(`Habits skipped today (no room): ${r.skipped.map((u) => u.title).join("; ")}`);
  return lines.join("\n");
}
