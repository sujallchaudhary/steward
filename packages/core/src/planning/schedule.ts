/**
 * The day scheduler: fits the day's work into real free time. Pure and deterministic (no LLM):
 * the model decides *what* matters today; this decides *when*, the way a good assistant would:
 *  - hard work goes into the user's high-energy hours, easy work into the dips
 *  - deadlines today are respected; priorities go first and early
 *  - buffers between blocks, long work split into ≤90-minute stretches, a lunch break
 *  - whatever doesn't fit is reported, never silently dropped
 *  - blocks the user pinned to a time are fixed; everything else flows around them
 */
import type { Energy } from "../db/schema.ts";
import { type DayRange, type Span, SLOT_MINUTES, minuteToHHmm, snapUp } from "./slots.ts";
export type ScheduleKind = "priority" | "due" | "task" | "learning" | "lunch" | "free";

export interface ScheduleItem {
  key: string;
  title: string;
  minutes: number;
  kind: Exclude<ScheduleKind, "lunch" | "free">;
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
  /** "part 1/2" for split work. */
  part?: string;
  /** Pinned by the user: fixed in place. */
  pinned?: boolean;
  pinId?: string;
}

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
}

export interface ScheduleResult {
  blocks: ScheduleBlock[];
  unscheduled: Array<{ key: string; title: string; minutes: number; reason: string }>;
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

const TIGHT_DEADLINE_MIN = 180;
/** How much each kind of work prefers earlier slots (per hour): priorities early, due items just before their deadline. */
const EARLY: Record<ScheduleItem["kind"], number> = { priority: 0.5, due: 0.15, task: 0.2, learning: 0.1 };
/**
 * "Earlier is better" stops counting after this many hours, so a night owl's high-energy evening
 * can beat a low-energy morning (13 hours × 0.5 used to outweigh any energy fit).
 */
const EARLY_CAP_HOURS = 4;

const free = (taken: Span[], start: number, minutes: number) => !taken.some(([a, b]) => start < b && start + minutes > a);

/** Split long work into near-equal stretches of at most `max` minutes on the grid that add up to the work (no tiny leftover). */
function chunks(item: ScheduleItem, max: number): Array<ScheduleItem & { part?: string }> {
  if (item.minutes <= max) return [item];
  const n = Math.ceil(item.minutes / max);
  const slots = Math.ceil(item.minutes / SLOT_MINUTES);
  return Array.from({ length: n }, (_, i) => ({
    ...item,
    key: `${item.key}#${i + 1}`,
    minutes: (Math.floor(slots / n) + (i < slots % n ? 1 : 0)) * SLOT_MINUTES,
    part: `${i + 1}/${n}`,
  }));
}

export function buildDaySchedule(input: ScheduleInput): ScheduleResult {
  const buffer = input.bufferMin ?? 10;
  const maxBlock = input.maxBlockMin ?? 90;
  const from = snapUp(Math.max(input.from, input.range.start));
  const end = input.range.end;
  // Calendar events keep a small margin; placed work keeps the buffer around it.
  const taken: Span[] = input.busy.map(([a, b]) => [a - 5, b + 5] as Span);
  const blocks: ScheduleBlock[] = [];
  const warnings: string[] = [];
  const span = (a: number, b: number) => `${minuteToHHmm(a)}–${minuteToHHmm(b)}`;

  // Pins first: the user fixed these. A pinned task keeps its plan kind (priority, due…) and isn't scheduled twice.
  const pins = [...(input.pins ?? [])].sort((a, b) => a.start - b.start);
  const pinnedItem = (i: ScheduleItem) => pins.find((p) => !p.keepFree && ((p.taskId && p.taskId === i.taskId) || (p.learningItemId && p.learningItemId === i.learningItemId)));
  for (const [n, p] of pins.entries()) {
    const pEnd = p.start + p.minutes;
    const match = input.items.find((i) => pinnedItem(i) === p);
    blocks.push({
      start: p.start,
      end: pEnd,
      title: p.title,
      kind: p.keepFree ? "free" : p.lunch ? "lunch" : (match?.kind ?? "task"),
      energy: p.keepFree || p.lunch ? "low" : (match?.energy ?? p.energy ?? "medium"),
      ...(p.taskId && !p.keepFree && { taskId: p.taskId }),
      ...(p.learningItemId && !p.keepFree && { learningItemId: p.learningItemId }),
      pinned: true,
      pinId: p.id,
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
        blocks.push({ start: s, end: s + input.lunch.minutes, title: "Lunch", kind: "lunch", energy: "low" });
        taken.push([s, s + input.lunch.minutes]);
        break;
      }
    }
  }

  let freeMinutes = 0;
  for (let s = from; s < end; s += SLOT_MINUTES) if (free(taken, s, SLOT_MINUTES)) freeMinutes += Math.min(SLOT_MINUTES, end - s);

  // How well a stretch suits work of this energy: the average fit over its 15-minute slots
  // (judging only the midpoint let a block straddle a dip as long as its middle was good).
  const fitOver = (energy: Energy, start: number, minutes: number) => {
    let sum = 0;
    let n = 0;
    for (let m = start; m < start + minutes; m += SLOT_MINUTES, n++) sum += FIT[energy][input.energyAt(m)];
    return n ? sum / n : 0;
  };

  const unscheduled: ScheduleResult["unscheduled"] = [];
  // Tight deadlines (within 3 hours) first, so a priority can't take the only slot before them;
  // everything else by rank. "Due by tonight" isn't urgent and shouldn't grab prime time.
  const tight = (i: ScheduleItem) => i.dueMinute !== undefined && i.dueMinute - from <= TIGHT_DEADLINE_MIN;
  const queue = input.items.filter((i) => !pinnedItem(i)).sort((a, b) => Number(tight(b)) - Number(tight(a)) || (tight(a) ? a.dueMinute! - b.dueMinute! : 0) || a.rank - b.rank);
  for (const item of queue) {
    const parts = chunks(item, maxBlock);
    let placed: ScheduleBlock[] = [];
    let fits = true;
    // Undo placement of split work that didn't fully fit: half a task in the plan helps nobody.
    const undo = () => taken.splice(taken.length - placed.length, placed.length);
    let earliestFirst = false;
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p]!;
      let best: { start: number; score: number } | null = null;
      // Leave room after this part for the parts still to come.
      const rest = parts.slice(p + 1).reduce((n, q) => n + q.minutes + buffer, 0);
      const lastStart = end - part.minutes - rest;
      const earliest = placed.length ? placed.at(-1)!.end + buffer : from;
      for (let s = snapUp(earliest); s <= lastStart; s += SLOT_MINUTES) {
        if (!free(taken, s, part.minutes)) continue;
        const padded = free(taken, s - buffer, part.minutes + 2 * buffer);
        const finish = s + part.minutes;
        if (part.dueMinute !== undefined && finish + rest > part.dueMinute) continue;
        const hoursLater = (s - from) / 60;
        const score =
          fitOver(part.energy, s, part.minutes) -
          Math.min(hoursLater, EARLY_CAP_HOURS) * EARLY[part.kind] -
          (padded ? 0 : 1.5); // back-to-back with no breathing room is a last resort
        if (!best || score > best.score) best = { start: s, score };
        if (earliestFirst) break;
      }
      if (!best && placed.length && !earliestFirst) {
        // An early part took the room a later part needed. Retry earliest-first: for ordered parts
        // that finds room whenever there is any.
        undo();
        placed = [];
        earliestFirst = true;
        p = -1;
        continue;
      }
      if (!best) {
        fits = false;
        break;
      }
      const block: ScheduleBlock = {
        start: best.start,
        end: best.start + part.minutes,
        title: part.title,
        kind: part.kind,
        energy: part.energy,
        ...(part.taskId && { taskId: part.taskId }),
        ...(part.learningItemId && { learningItemId: part.learningItemId }),
        ...(part.part && { part: part.part }),
      };
      placed.push(block);
      taken.push([block.start - buffer, block.end + buffer]);
    }
    if (fits) {
      blocks.push(...placed);
    } else {
      undo();
      unscheduled.push({
        key: item.key,
        title: item.title,
        minutes: item.minutes,
        reason: item.dueMinute !== undefined ? `no free ${item.minutes} min before ${minuteToHHmm(item.dueMinute)}` : `no free ${Math.min(item.minutes, maxBlock)} min left today`,
      });
    }
  }

  blocks.sort((a, b) => a.start - b.start);
  return { blocks, unscheduled, freeMinutes, plannedMinutes: blocks.filter((b) => b.kind !== "lunch" && b.kind !== "free").reduce((n, b) => n + (b.end - b.start), 0), warnings };
}

/** A compact timetable for chat: "09:30–11:00 Write the proposal". */
export function renderSchedule(r: Pick<ScheduleResult, "blocks" | "unscheduled">, from = 0): string {
  const lines = r.blocks
    .filter((b) => b.end > from)
    .map((b) => `${minuteToHHmm(b.start)}–${minuteToHHmm(b.end)} ${b.kind === "lunch" ? (b.pinned ? b.title : "Lunch") : b.kind === "free" ? `Keep free${b.title && b.title !== "Keep free" ? `: ${b.title}` : ""}` : b.title}${b.part ? ` (part ${b.part})` : ""}${b.pinned ? " (pinned)" : ""}`);
  if (r.unscheduled.length) lines.push(`Doesn't fit today: ${r.unscheduled.map((u) => u.title).join("; ")}`);
  return lines.join("\n");
}
