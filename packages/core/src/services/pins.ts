/**
 * Pins: blocks the user fixed to a time today ("gym at 6", "move the proposal to 3pm", "keep 4–5pm
 * free"). Stored per local day (schedule_pins), so they survive replans and (auto-)reshuffles; the
 * scheduler places them first and flows everything else around them. Unpinning never deletes.
 */
import { and, asc, eq, isNull } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type StoredSchedule, learningItems, schedulePins, tasks } from "../db/schema.ts";
import { minuteToHHmm } from "../planning/slots.ts";
import { resolveId } from "./ids.ts";
import { learnedPace, plannedMinutes, reschedule } from "./schedule.ts";
import type { DayContext } from "./today.ts";

export type SchedulePin = typeof schedulePins.$inferSelect;

/** Default length of a pin that isn't a task with an estimate (gym, lunch, keep free). */
export const DEFAULT_PIN_MINUTES = 60;

export async function activePins(db: DB, day: string): Promise<SchedulePin[]> {
  return db
    .select()
    .from(schedulePins)
    .where(and(eq(schedulePins.date, day), isNull(schedulePins.removedAt)))
    .orderBy(asc(schedulePins.startMin), asc(schedulePins.createdAt));
}

export interface PinInput {
  /** Free-text title ("Gym"); optional when taskId/learningItemId is given. */
  title?: string;
  /** Full id or short-id prefix. */
  taskId?: string;
  learningItemId?: string;
  /** Local minute of the day. */
  start: number;
  /** Defaults to the task's planned minutes (estimate × pace), else 60. */
  minutes?: number;
  keepFree?: boolean;
}

export interface PinResult {
  pin: SchedulePin;
  /** The pin it replaced (same task or title already pinned today), if any. */
  moved: SchedulePin | null;
  schedule: StoredSchedule;
  /** Warnings about this pin (e.g. it overlaps a calendar event). */
  warnings: string[];
}

const sameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const warningsFor = (s: StoredSchedule, title: string) => (s.warnings ?? []).filter((w) => w.startsWith(`"${title}"`));

/**
 * Pin a block to a time today and rebuild the timetable (a new plan version; pins carry over).
 * Pinning the same task or title again moves it rather than adding a second one.
 */
export async function pinBlock(db: DB, ctx: DayContext, input: PinInput): Promise<PinResult> {
  if (!Number.isInteger(input.start) || input.start < 0 || input.start >= 24 * 60) throw new Error("Pick a time of day between 00:00 and 23:59.");
  const taskId = input.taskId ? await resolveId(db, tasks, tasks.id, input.taskId) : undefined;
  const learningItemId = !taskId && input.learningItemId ? await resolveId(db, learningItems, learningItems.id, input.learningItemId) : undefined;
  const [task] = taskId ? await db.select().from(tasks).where(eq(tasks.id, taskId)) : [];
  const [item] = learningItemId ? await db.select().from(learningItems).where(eq(learningItems.id, learningItemId)) : [];
  const title = (input.title?.trim() || task?.title || (item && `Learn: ${item.title}`) || (input.keepFree ? "Keep free" : "")).slice(0, 200);
  if (!title) throw new Error("Say what to pin: a title or a task id.");

  let minutes = input.minutes;
  if (!minutes) minutes = task ? plannedMinutes(task, await learnedPace(db, ctx.now)) : item?.estMin ? Math.min(90, item.estMin) : DEFAULT_PIN_MINUTES;
  minutes = Math.max(5, Math.min(minutes, 24 * 60 - input.start));

  const existing = await activePins(db, ctx.day);
  const prev =
    existing.find((p) => (taskId && p.taskId === taskId) || (learningItemId && p.learningItemId === learningItemId)) ??
    existing.find((p) => !taskId && !learningItemId && Boolean(p.keepFree) === Boolean(input.keepFree) && sameTitle(p.title, title) && !(input.keepFree && sameTitle(title, "Keep free"))) ??
    null;
  if (prev) await db.update(schedulePins).set({ removedAt: ctx.now }).where(eq(schedulePins.id, prev.id));
  const [pin] = await db
    .insert(schedulePins)
    .values({ date: ctx.day, title, startMin: input.start, minutes, taskId: taskId ?? null, learningItemId: learningItemId ?? null, keepFree: Boolean(input.keepFree) })
    .returning();
  const at = minuteToHHmm(input.start);
  const { schedule } = await reschedule(db, ctx, `pinned: "${title}" at ${at}`);
  const warnings = warningsFor(schedule, title);
  if (input.start + minutes <= ctx.minuteNow) warnings.push(`"${title}" (${at}) is already past today`);
  return { pin: pin!, moved: prev, schedule, warnings };
}

/** Find today's pin by id (prefix), task id (prefix) or title. */
export async function findPin(db: DB, day: string, match: { pinId?: string; taskId?: string; title?: string }): Promise<SchedulePin> {
  const pins = await activePins(db, day);
  const id = (match.pinId ?? match.taskId)?.trim().toLowerCase();
  const found =
    (match.pinId && pins.find((p) => p.id.startsWith(id!))) ||
    (match.taskId && pins.find((p) => p.taskId?.startsWith(id!))) ||
    (match.title && (pins.find((p) => sameTitle(p.title, match.title!)) ?? pins.find((p) => p.title.toLowerCase().includes(match.title!.trim().toLowerCase()))));
  if (!found) throw new Error(pins.length ? `No pin like that today. Pinned: ${pins.map((p) => `"${p.title}"`).join(", ")}.` : "Nothing is pinned today.");
  return found;
}

/** Unpin (keeps the row, sets removed_at) and rebuild today's timetable. */
export async function unpinBlock(db: DB, ctx: DayContext, match: { pinId?: string; taskId?: string; title?: string }): Promise<{ pin: SchedulePin; schedule: StoredSchedule }> {
  const pin = await findPin(db, ctx.day, match);
  await db.update(schedulePins).set({ removedAt: ctx.now }).where(eq(schedulePins.id, pin.id));
  const { schedule } = await reschedule(db, ctx, `unpinned: "${pin.title}"`);
  return { pin, schedule };
}
