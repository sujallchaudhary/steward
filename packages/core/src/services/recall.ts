/**
 * Spaced recall: one flashcard per learning item with a takeaway, scheduled with FSRS (ts-fsrs).
 * The question defaults to "What was your main takeaway from …?" and the answer is the takeaway;
 * other features can supply a better question via `upsertRecallCard(db, item, { prompt })`.
 *
 * Storage: the ts-fsrs card is split into real timestamp columns (`due_at`, `last_review_at`) and a
 * jsonb blob with the rest of its (numeric) state, so dates never round-trip through JSON strings.
 */
import { and, asc, eq, isNotNull, isNull, like, lte, sql } from "drizzle-orm";
import { DefaultScheduler, Rating } from "ts-fsrs";
import type { DB } from "../db/client.ts";
import { type RecallFsrsState, learningItems, learningTracks, nudges, recallCards } from "../db/schema.ts";
import { resolveId } from "./ids.ts";

export type RecallCard = typeof recallCards.$inferSelect;
type Scheduler = DefaultScheduler<"FSRS-7">;
type FsrsCard = ReturnType<Scheduler["newCard"]>;

export const RECALL_RATINGS = ["again", "hard", "good", "easy"] as const;
export type RecallRating = (typeof RECALL_RATINGS)[number];
const GRADE = { again: Rating.Again, hard: Rating.Hard, good: Rating.Good, easy: Rating.Easy } as const;

/** A new card's first recall comes a day after the takeaway, not the same minute. */
const FIRST_RECALL_MS = 86_400_000;

let scheduler: Promise<Scheduler> | undefined;
/** FSRS-7 pinned explicitly (ts-fsrs' default may move); no fuzz, so schedules are deterministic. */
function fsrs(): Promise<Scheduler> {
  scheduler ??= DefaultScheduler({ version: "FSRS-7", desiredRetention: 0.9, enableFuzz: false });
  return scheduler;
}

export const defaultRecallPrompt = (title: string) => `What was your main takeaway from “${title}”?`;

function toFsrs(row: RecallCard): FsrsCard {
  return { ...(row.fsrs as unknown as Omit<FsrsCard, "dueAt" | "lastReviewAt">), dueAt: row.dueAt, lastReviewAt: row.lastReviewAt } as FsrsCard;
}
function fromFsrs(card: FsrsCard): { fsrs: RecallFsrsState; dueAt: Date; lastReviewAt: Date | null } {
  const { dueAt, lastReviewAt, ...rest } = card;
  return { fsrs: rest as unknown as RecallFsrsState, dueAt, lastReviewAt };
}

export const resolveRecallCardId = (db: DB, idOrPrefix: string) => resolveId(db, recallCards, recallCards.id, idOrPrefix);

export async function getRecallCard(db: DB, idOrPrefix: string): Promise<RecallCard> {
  const id = await resolveRecallCardId(db, idOrPrefix);
  const [row] = await db.select().from(recallCards).where(eq(recallCards.id, id));
  if (!row) throw new Error("recall card not found");
  return row;
}

export interface RecallCardInput {
  /** A better question than the default (e.g. a session's check question). Kept until replaced. */
  prompt?: string;
  /** Defaults to the item's takeaway. */
  answer?: string;
}

/**
 * Create or update the one card for a learning item. A new card gets the default prompt unless
 * `prompt` is given; an existing card keeps its prompt (and its FSRS schedule) unless `prompt` is given.
 */
export async function upsertRecallCard(db: DB, itemIdOrPrefix: string, input: RecallCardInput = {}, now: Date): Promise<RecallCard> {
  const itemId = await resolveId(db, learningItems, learningItems.id, itemIdOrPrefix);
  const [item] = await db.select().from(learningItems).where(eq(learningItems.id, itemId));
  if (!item) throw new Error("item not found");
  const answer = (input.answer ?? item.takeaway ?? "").trim().slice(0, 1000);
  const prompt = input.prompt?.trim().slice(0, 500) || undefined;
  const [existing] = await db.select().from(recallCards).where(eq(recallCards.learningItemId, itemId));
  if (existing) {
    if (!prompt && (!answer || answer === existing.answer)) return existing;
    const [row] = await db
      .update(recallCards)
      .set({ ...(prompt && { prompt }), ...(answer && { answer }), updatedAt: now })
      .where(eq(recallCards.id, existing.id))
      .returning();
    return row!;
  }
  if (!answer) throw new Error("a recall card needs an answer (save a takeaway first)");
  const card = (await fsrs()).newCard({ now, cardId: itemId });
  const [row] = await db
    .insert(recallCards)
    .values({
      learningItemId: itemId,
      prompt: prompt ?? defaultRecallPrompt(item.title),
      answer,
      ...fromFsrs(card),
      dueAt: new Date(now.getTime() + FIRST_RECALL_MS),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: recallCards.learningItemId })
    .returning();
  return row ?? (await db.select().from(recallCards).where(eq(recallCards.learningItemId, itemId)))[0]!;
}

/** Cards for takeaways saved before recall existed (or written outside the service). Idempotent. */
export async function syncRecallCards(db: DB, now: Date): Promise<number> {
  const missing = await db
    .select({ id: learningItems.id })
    .from(learningItems)
    .leftJoin(recallCards, eq(recallCards.learningItemId, learningItems.id))
    .where(and(isNotNull(learningItems.takeaway), sql`trim(${learningItems.takeaway}) <> ''`, isNull(recallCards.id)));
  for (const m of missing) await upsertRecallCard(db, m.id, {}, now);
  return missing.length;
}

export interface DueRecallCard {
  id: string;
  prompt: string;
  itemId: string;
  itemTitle: string;
  trackId: string | null;
  trackTitle: string | null;
  dueAt: Date;
  reps: number;
  lapses: number;
}

const dueSelect = {
  id: recallCards.id,
  prompt: recallCards.prompt,
  itemId: learningItems.id,
  itemTitle: learningItems.title,
  trackId: learningItems.trackId,
  trackTitle: learningTracks.title,
  dueAt: recallCards.dueAt,
  fsrs: recallCards.fsrs,
};

/** Due, unsuspended cards, most overdue first. No answers: reveal them with `getRecallCard`. */
export async function dueRecallCards(db: DB, now: Date, limit = 50): Promise<DueRecallCard[]> {
  const rows = await db
    .select(dueSelect)
    .from(recallCards)
    .innerJoin(learningItems, eq(learningItems.id, recallCards.learningItemId))
    .leftJoin(learningTracks, eq(learningTracks.id, learningItems.trackId))
    .where(and(isNull(recallCards.suspendedAt), lte(recallCards.dueAt, now)))
    .orderBy(asc(recallCards.dueAt), asc(recallCards.createdAt))
    .limit(limit);
  return rows.map(({ fsrs, ...r }) => ({ ...r, reps: Number(fsrs.reps ?? 0), lapses: Number(fsrs.lapses ?? 0) }));
}

export async function countDueRecallCards(db: DB, now: Date): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(recallCards)
    .where(and(isNull(recallCards.suspendedAt), lte(recallCards.dueAt, now)));
  return row?.n ?? 0;
}

/** Days until the next review for each rating, if the card were rated at `now` (for button labels). */
export async function previewRecallIntervals(card: RecallCard, now: Date): Promise<Record<RecallRating, number>> {
  const s = await fsrs();
  const out = {} as Record<RecallRating, number>;
  for (const r of RECALL_RATINGS) {
    const next = s.review({ card: toFsrs(card), grade: GRADE[r], now }).card;
    out[r] = (next.dueAt.getTime() - now.getTime()) / 86_400_000;
  }
  return out;
}

export interface RecallReview {
  card: RecallCard;
  /** Days until the next review. */
  intervalDays: number;
  lapsed: boolean;
}

export async function reviewRecallCard(db: DB, idOrPrefix: string, rating: RecallRating, now: Date): Promise<RecallReview> {
  const current = await getRecallCard(db, idOrPrefix);
  const before = toFsrs(current);
  const { card: next } = (await fsrs()).review({ card: before, grade: GRADE[rating], now });
  const [row] = await db
    .update(recallCards)
    .set({ ...fromFsrs(next), lastRating: GRADE[rating], updatedAt: now })
    .where(eq(recallCards.id, current.id))
    .returning();
  return {
    card: row!,
    intervalDays: (next.dueAt.getTime() - now.getTime()) / 86_400_000,
    lapsed: Number(next.lapses ?? 0) > Number(before.lapses ?? 0),
  };
}

/** Stop (or resume) asking a card. Resuming makes it due now. */
export async function suspendRecallCard(db: DB, idOrPrefix: string, suspended: boolean, now: Date): Promise<RecallCard> {
  const id = await resolveRecallCardId(db, idOrPrefix);
  const [row] = await db
    .update(recallCards)
    .set(suspended ? { suspendedAt: now, updatedAt: now } : { suspendedAt: null, dueAt: now, updatedAt: now })
    .where(eq(recallCards.id, id))
    .returning();
  if (!row) throw new Error("recall card not found");
  return row;
}

/** Estimated probability of recalling a card right now (0-1); null until it has been reviewed once. */
export async function recallRetrievability(card: RecallCard, now: Date): Promise<number | null> {
  if (!card.lastReviewAt) return null;
  const s = await fsrs();
  const elapsed = Math.max(0, s.chrono.difference(card.lastReviewAt, now));
  return s.model.forgettingCurve(toFsrs(card), elapsed);
}

export interface TrackRetention {
  trackId: string | null;
  trackTitle: string | null;
  cards: number;
  reviewed: number;
  due: number;
  /** Mean retrievability of reviewed, active cards (0-1); null when nothing is reviewed yet. */
  retention: number | null;
}

export interface RecallStatus {
  total: number;
  due: number;
  suspended: number;
  nextDueAt: Date | null;
  /** Mean retrievability over all reviewed, active cards. */
  retention: number | null;
  tracks: TrackRetention[];
  /** Lowest-retrievability reviewed cards (the topics slipping most). */
  weakest: Array<{ id: string; itemTitle: string; trackTitle: string | null; retention: number; lapses: number }>;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export async function recallStatus(db: DB, now: Date): Promise<RecallStatus> {
  const rows = await db
    .select({ card: recallCards, trackId: learningItems.trackId, trackTitle: learningTracks.title, itemTitle: learningItems.title })
    .from(recallCards)
    .innerJoin(learningItems, eq(learningItems.id, recallCards.learningItemId))
    .leftJoin(learningTracks, eq(learningTracks.id, learningItems.trackId));
  const active = rows.filter((r) => !r.card.suspendedAt);
  const scored = await Promise.all(active.map(async (r) => ({ ...r, r: await recallRetrievability(r.card, now) })));
  const byTrack = new Map<string | null, typeof scored>();
  for (const s of scored) byTrack.set(s.trackId, [...(byTrack.get(s.trackId) ?? []), s]);
  const tracks: TrackRetention[] = [...byTrack.entries()].map(([trackId, list]) => ({
    trackId,
    trackTitle: list[0]?.trackTitle ?? null,
    cards: list.length,
    reviewed: list.filter((x) => x.r !== null).length,
    due: list.filter((x) => x.card.dueAt <= now).length,
    retention: mean(list.flatMap((x) => (x.r === null ? [] : [x.r]))),
  }));
  const reviewed = scored.filter((x): x is typeof x & { r: number } => x.r !== null);
  const upcoming = active.map((r) => r.card.dueAt).sort((a, b) => a.getTime() - b.getTime());
  return {
    total: rows.length,
    due: active.filter((r) => r.card.dueAt <= now).length,
    suspended: rows.length - active.length,
    nextDueAt: upcoming.find((d) => d > now) ?? null,
    retention: mean(reviewed.map((x) => x.r)),
    tracks,
    weakest: reviewed
      .sort((a, b) => a.r - b.r)
      .slice(0, 3)
      .map((x) => ({ id: x.card.id, itemTitle: x.itemTitle, trackTitle: x.trackTitle, retention: x.r, lapses: Number(x.card.fsrs.lapses ?? 0) })),
  };
}

/** Recall questions already offered proactively on a local day (nudge keys `recall:<cardId>:<day>`). */
export async function recallOffersOn(db: DB, day: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(nudges)
    .where(and(eq(nudges.type, "recall"), like(nudges.matterKey, `recall:%:${day}`)));
  return row?.n ?? 0;
}

/** "10 minutes", "5 hours", "4 days", "3 months". */
export function formatInterval(days: number): string {
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (days < 1 / 24) return plural(Math.max(1, Math.round(days * 1440)), "minute");
  if (days < 1) return plural(Math.round(days * 24), "hour");
  if (days < 60) return plural(Math.round(days), "day");
  if (days < 730) return plural(Math.round(days / 30), "month");
  return plural(Math.round(days / 365), "year");
}

/** Short form for buttons: "10m", "5h", "4d", "3mo", "2y". */
export function shortInterval(days: number): string {
  if (days < 1 / 24) return `${Math.max(1, Math.round(days * 1440))}m`;
  if (days < 1) return `${Math.round(days * 24)}h`;
  if (days < 60) return `${Math.round(days)}d`;
  if (days < 730) return `${Math.round(days / 30)}mo`;
  return `${Math.round(days / 365)}y`;
}
