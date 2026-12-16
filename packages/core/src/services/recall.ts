/**
 * Spaced recall, scheduled with FSRS (ts-fsrs). Every learning item with a takeaway has a "main" card:
 * the question defaults to "What was your main takeaway from …?" and the answer is the takeaway;
 * other features can supply a better question via `upsertRecallCard(db, item, { prompt })`.
 * Lens cards (cause, contrast, example, application) are added in the background by
 * brain/src/recall-cards.ts through `saveLensCards`; each answer is checked against the takeaway first.
 *
 * Leeches: a card that lapses `LEECH_LAPSES` times is suspended and flagged (`leech_at`) until the user
 * rewrites, splits or drops it. Reviews are logged in `recall_reviews` (true retention, daily cap).
 * Due lists respect the profile's daily cap and put the lowest recall probability first, never two
 * cards of the same item back to back. FSRS aims for the profile's desired retention.
 *
 * Storage: the ts-fsrs card is split into real timestamp columns (`due_at`, `last_review_at`) and a
 * jsonb blob with the rest of its (numeric) state, so dates never round-trip through JSON strings.
 */
import { and, asc, countDistinct, desc, eq, gte, inArray, isNotNull, isNull, like, lte, sql } from "drizzle-orm";
import { DefaultScheduler, Rating } from "ts-fsrs";
import type { DB } from "../db/client.ts";
import { DEFAULT_SETTINGS, type RecallFsrsState, learningItems, learningTracks, nudges, recallCards, recallReviews } from "../db/schema.ts";
import { localDate, localToDate } from "../time.ts";
import { resolveId } from "./ids.ts";
import { getProfile } from "./profile.ts";
import { relatedToItem } from "./semantic.ts";

export type RecallCard = typeof recallCards.$inferSelect;
type Scheduler = DefaultScheduler<"FSRS-7">;
type FsrsCard = ReturnType<Scheduler["newCard"]>;

export const RECALL_RATINGS = ["again", "hard", "good", "easy"] as const;
export type RecallRating = (typeof RECALL_RATINGS)[number];
const GRADE = { again: Rating.Again, hard: Rating.Hard, good: Rating.Good, easy: Rating.Easy } as const;

/** A new card's first recall comes a day after the takeaway, not the same minute. */
const FIRST_RECALL_MS = 86_400_000;

/** Lapses after which a card is suspended as a leech (Anki's default threshold is 8; ours is stricter). */
export const LEECH_LAPSES = 6;
export const MAIN_LENS = "main";
/** Allowed desired-retention range (FSRS guidance: below 0.8 forgets too much, above 0.97 costs too many reviews). */
export const RETENTION_RANGE = { min: 0.8, max: 0.97 } as const;

const clampRetention = (r: unknown) => {
  const n = typeof r === "number" && Number.isFinite(r) ? r : DEFAULT_SETTINGS.recallRetention;
  return Math.min(RETENTION_RANGE.max, Math.max(RETENTION_RANGE.min, n));
};

const schedulers = new Map<number, Promise<Scheduler>>();
/** FSRS-7 pinned explicitly (ts-fsrs' default may move); no fuzz, so schedules are deterministic. One per retention. */
function fsrs(desiredRetention: number = DEFAULT_SETTINGS.recallRetention): Promise<Scheduler> {
  const r = clampRetention(desiredRetention);
  let s = schedulers.get(r);
  if (!s) {
    s = DefaultScheduler({ version: "FSRS-7", desiredRetention: r, enableFuzz: false });
    schedulers.set(r, s);
  }
  return s;
}

/** The recall settings from the profile (with defaults and the retention clamped to the allowed range). */
export async function recallSettings(db: DB): Promise<{ dailyCap: number; retention: number; tz: string }> {
  const p = await getProfile(db);
  const cap = Number(p.settings.recallDailyCap);
  return {
    dailyCap: Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : DEFAULT_SETTINGS.recallDailyCap,
    retention: clampRetention(p.settings.recallRetention),
    tz: p.timezone,
  };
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
  const isMain = and(eq(recallCards.learningItemId, itemId), eq(recallCards.lens, MAIN_LENS));
  const [existing] = await db.select().from(recallCards).where(isMain);
  if (existing) {
    if (!prompt && (!answer || answer === existing.answer)) return existing;
    const answerChanged = Boolean(answer && answer !== existing.answer);
    const [row] = await db
      .update(recallCards)
      // A new takeaway means the lens cards need regenerating (lenses_at back to pending).
      .set({ ...(prompt && { prompt }), ...(answer && { answer }), ...(answerChanged && { lensesAt: null }), updatedAt: now })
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
      lens: MAIN_LENS,
      prompt: prompt ?? defaultRecallPrompt(item.title),
      answer,
      ...fromFsrs(card),
      dueAt: new Date(now.getTime() + FIRST_RECALL_MS),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: [recallCards.learningItemId, recallCards.lens] })
    .returning();
  return row ?? (await db.select().from(recallCards).where(isMain))[0]!;
}

// ---------- Lens cards (generated in the background, validated in brain) ----------
export interface LensCardInput {
  lens: string;
  prompt: string;
  answer: string;
}

/** Main cards whose lens cards are pending (new or changed takeaway in the last 30 days), oldest first. */
export async function pendingLensItems(db: DB, now: Date, limit = 2): Promise<string[]> {
  const rows = await db
    .select({ itemId: recallCards.learningItemId })
    .from(recallCards)
    .where(
      and(
        eq(recallCards.lens, MAIN_LENS),
        isNull(recallCards.lensesAt),
        isNull(recallCards.droppedAt),
        gte(recallCards.updatedAt, new Date(now.getTime() - 30 * 86_400_000)),
      ),
    )
    .orderBy(asc(recallCards.updatedAt))
    .limit(limit);
  return rows.map((r) => r.itemId);
}

/** Mark an item's lens generation as done for its current takeaway (even when no card survived validation). */
export async function markLensesDone(db: DB, itemId: string, now: Date): Promise<void> {
  await db.update(recallCards).set({ lensesAt: now }).where(and(eq(recallCards.learningItemId, itemId), eq(recallCards.lens, MAIN_LENS)));
}

/**
 * Store validated lens cards for an item (one per lens). An existing lens card keeps its FSRS schedule
 * and gets the new wording; generated lenses that are no longer produced are retired (never deleted).
 * Cards the user dropped stay dropped. Marks the main card's lenses as done.
 */
export async function saveLensCards(db: DB, itemId: string, cards: LensCardInput[], now: Date): Promise<RecallCard[]> {
  const existing = await db.select().from(recallCards).where(eq(recallCards.learningItemId, itemId));
  const out: RecallCard[] = [];
  const kept = new Set<string>();
  for (const c of cards) {
    const lens = c.lens.trim().slice(0, 40);
    if (!lens || lens === MAIN_LENS || kept.has(lens)) continue;
    kept.add(lens);
    const prompt = c.prompt.trim().slice(0, 500);
    const answer = c.answer.trim().slice(0, 1000);
    const prev = existing.find((e) => e.lens === lens);
    if (prev) {
      if (prev.droppedAt) continue;
      const [row] = await db.update(recallCards).set({ prompt, answer, updatedAt: now }).where(eq(recallCards.id, prev.id)).returning();
      out.push(row!);
      continue;
    }
    const [row] = await db
      .insert(recallCards)
      .values({ learningItemId: itemId, lens, prompt, answer, ...fromFsrs((await fsrs()).newCard({ now })), dueAt: new Date(now.getTime() + FIRST_RECALL_MS), createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: [recallCards.learningItemId, recallCards.lens] })
      .returning();
    if (row) out.push(row);
  }
  const stale = existing.filter((e) => GENERATED_LENSES.has(e.lens) && !kept.has(e.lens) && !e.droppedAt).map((e) => e.id);
  if (stale.length) await db.update(recallCards).set({ droppedAt: now, suspendedAt: now, updatedAt: now }).where(inArray(recallCards.id, stale));
  await markLensesDone(db, itemId, now);
  return out;
}

export const RECALL_LENSES = ["cause", "contrast", "example", "application"] as const;
export type RecallLens = (typeof RECALL_LENSES)[number];
const GENERATED_LENSES = new Set<string>(RECALL_LENSES);

/** Cards for takeaways saved before recall existed (or written outside the service). Idempotent. */
export async function syncRecallCards(db: DB, now: Date): Promise<number> {
  const missing = await db
    .select({ id: learningItems.id })
    .from(learningItems)
    .leftJoin(recallCards, and(eq(recallCards.learningItemId, learningItems.id), eq(recallCards.lens, MAIN_LENS)))
    .where(and(isNotNull(learningItems.takeaway), sql`trim(${learningItems.takeaway}) <> ''`, isNull(recallCards.id)));
  for (const m of missing) await upsertRecallCard(db, m.id, {}, now);
  return missing.length;
}

export interface DueRecallCard {
  id: string;
  prompt: string;
  lens: string;
  itemId: string;
  itemTitle: string;
  trackId: string | null;
  trackTitle: string | null;
  dueAt: Date;
  reps: number;
  lapses: number;
  /** Estimated recall probability now (0-1); null for a card never reviewed. */
  retrievability: number | null;
}

export interface DueOptions {
  /** Don't start with a card of this item (the one just reviewed): siblings are never back to back. */
  avoidItemId?: string | null;
  /** Ignore the daily review cap (counts and status only). */
  ignoreCap?: boolean;
}

/**
 * Lowest recall probability first (reviewed cards), then never-reviewed cards by due time; then
 * reordered so two cards of the same item never follow each other when another item is available.
 */
export function orderDueCards<T extends { itemId: string; retrievability: number | null; dueAt: Date }>(cards: T[], avoidItemId?: string | null): T[] {
  const sorted = [...cards].sort((a, b) => {
    if ((a.retrievability === null) !== (b.retrievability === null)) return a.retrievability === null ? 1 : -1;
    if (a.retrievability !== null && b.retrievability !== null && a.retrievability !== b.retrievability) return a.retrievability - b.retrievability;
    return a.dueAt.getTime() - b.dueAt.getTime();
  });
  const out: T[] = [];
  let prev = avoidItemId ?? null;
  while (sorted.length) {
    const i = Math.max(0, sorted.findIndex((c) => c.itemId !== prev));
    const [c] = sorted.splice(i, 1);
    out.push(c!);
    prev = c!.itemId;
  }
  return out;
}

const dayStart = (now: Date, tz: string) => localToDate(localDate(now, tz), "00:00", tz);

/** Distinct cards reviewed since local midnight (what the daily cap counts). */
export async function recallReviewedToday(db: DB, now: Date, tz?: string): Promise<number> {
  const zone = tz ?? (await getProfile(db)).timezone;
  const [row] = await db
    .select({ n: countDistinct(recallReviews.cardId) })
    .from(recallReviews)
    .where(and(gte(recallReviews.reviewedAt, dayStart(now, zone)), lte(recallReviews.reviewedAt, now)));
  return Number(row?.n ?? 0);
}

/** How many more cards the daily cap allows today. */
export async function recallLeftToday(db: DB, now: Date): Promise<number> {
  const { dailyCap, tz } = await recallSettings(db);
  return Math.max(0, dailyCap - (await recallReviewedToday(db, now, tz)));
}

/**
 * Due, unsuspended cards within today's review cap, lowest recall probability first, siblings apart.
 * No answers: reveal them with `getRecallCard`.
 */
export async function dueRecallCards(db: DB, now: Date, limit = 50, opts: DueOptions = {}): Promise<DueRecallCard[]> {
  const room = opts.ignoreCap ? limit : Math.min(limit, await recallLeftToday(db, now));
  if (room <= 0) return [];
  const rows = await db
    .select({ card: recallCards, itemTitle: learningItems.title, trackId: learningItems.trackId, trackTitle: learningTracks.title })
    .from(recallCards)
    .innerJoin(learningItems, eq(learningItems.id, recallCards.learningItemId))
    .leftJoin(learningTracks, eq(learningTracks.id, learningItems.trackId))
    .where(and(isNull(recallCards.suspendedAt), lte(recallCards.dueAt, now)))
    .orderBy(asc(recallCards.dueAt), asc(recallCards.createdAt))
    .limit(500);
  const cards = await Promise.all(
    rows.map(async ({ card, ...r }) => ({
      id: card.id,
      prompt: card.prompt,
      lens: card.lens,
      itemId: card.learningItemId,
      itemTitle: r.itemTitle,
      trackId: r.trackId,
      trackTitle: r.trackTitle,
      dueAt: card.dueAt,
      reps: Number(card.fsrs.reps ?? 0),
      lapses: Number(card.fsrs.lapses ?? 0),
      retrievability: await recallRetrievability(card, now),
    })),
  );
  return orderDueCards(cards, opts.avoidItemId).slice(0, room);
}

/** All due, unsuspended cards (ignores the daily cap). */
export async function countDueRecallCards(db: DB, now: Date): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(recallCards)
    .where(and(isNull(recallCards.suspendedAt), lte(recallCards.dueAt, now)));
  return row?.n ?? 0;
}

/**
 * Days until the next review for each rating, if the card were rated at `now` (for button labels).
 * Pass the profile's desired retention (`recallSettings`); defaults to 0.90.
 */
export async function previewRecallIntervals(card: RecallCard, now: Date, retention?: number): Promise<Record<RecallRating, number>> {
  const s = await fsrs(retention);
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
  /** This review made the card a leech: it is now suspended until rewritten, split or dropped. */
  leech: boolean;
}

export async function reviewRecallCard(db: DB, idOrPrefix: string, rating: RecallRating, now: Date): Promise<RecallReview> {
  const current = await getRecallCard(db, idOrPrefix);
  const { retention } = await recallSettings(db);
  const before = toFsrs(current);
  const retrievability = await recallRetrievability(current, now);
  const { card: next } = (await fsrs(retention)).review({ card: before, grade: GRADE[rating], now });
  const lapses = Number(next.lapses ?? 0);
  const lapsed = lapses > Number(before.lapses ?? 0);
  const leech = lapsed && lapses >= LEECH_LAPSES && !current.leechAt;
  const [row] = await db
    .update(recallCards)
    .set({ ...fromFsrs(next), lastRating: GRADE[rating], updatedAt: now, ...(leech && { suspendedAt: now, leechAt: now }) })
    .where(eq(recallCards.id, current.id))
    .returning();
  await db.insert(recallReviews).values({ cardId: current.id, rating: GRADE[rating], retrievability, reviewedAt: now });
  return { card: row!, intervalDays: (next.dueAt.getTime() - now.getTime()) / 86_400_000, lapsed, leech };
}

/** Stop (or resume) asking a card. Resuming makes it due now (and clears a leech or drop). */
export async function suspendRecallCard(db: DB, idOrPrefix: string, suspended: boolean, now: Date): Promise<RecallCard> {
  const id = await resolveRecallCardId(db, idOrPrefix);
  const [row] = await db
    .update(recallCards)
    .set(suspended ? { suspendedAt: now, updatedAt: now } : { suspendedAt: null, leechAt: null, droppedAt: null, dueAt: now, updatedAt: now })
    .where(eq(recallCards.id, id))
    .returning();
  if (!row) throw new Error("recall card not found");
  return row;
}

// ---------- Leeches: Rewrite / Split / Drop ----------
export interface LeechCard {
  id: string;
  prompt: string;
  /** Shown only for leeches: the user has already tried (and missed) this card many times. */
  answer: string;
  lens: string;
  itemId: string;
  itemTitle: string;
  trackTitle: string | null;
  lapses: number;
  leechAt: Date;
}

/** Cards suspended as leeches, waiting for Rewrite / Split / Drop. */
export async function leechRecallCards(db: DB): Promise<LeechCard[]> {
  const rows = await db
    .select({ card: recallCards, itemTitle: learningItems.title, trackTitle: learningTracks.title })
    .from(recallCards)
    .innerJoin(learningItems, eq(learningItems.id, recallCards.learningItemId))
    .leftJoin(learningTracks, eq(learningTracks.id, learningItems.trackId))
    .where(and(isNotNull(recallCards.leechAt), isNull(recallCards.droppedAt), isNotNull(recallCards.suspendedAt)))
    .orderBy(desc(recallCards.leechAt));
  return rows.map(({ card, itemTitle, trackTitle }) => ({
    id: card.id,
    prompt: card.prompt,
    answer: card.answer,
    lens: card.lens,
    itemId: card.learningItemId,
    itemTitle,
    trackTitle,
    lapses: Number(card.fsrs.lapses ?? 0),
    leechAt: card.leechAt!,
  }));
}

/** New wording for a card (usually a leech): fresh FSRS state, first recall tomorrow, active again. */
export async function rewriteRecallCard(db: DB, idOrPrefix: string, input: { prompt: string; answer?: string }, now: Date): Promise<RecallCard> {
  const current = await getRecallCard(db, idOrPrefix);
  const prompt = input.prompt.trim().slice(0, 500);
  const answer = input.answer?.trim().slice(0, 1000) || current.answer;
  if (!prompt) throw new Error("a rewritten card needs a question");
  const [row] = await db
    .update(recallCards)
    .set({
      prompt,
      answer,
      ...fromFsrs((await fsrs()).newCard({ now })),
      dueAt: new Date(now.getTime() + FIRST_RECALL_MS),
      lastRating: null,
      suspendedAt: null,
      leechAt: null,
      droppedAt: null,
      updatedAt: now,
    })
    .where(eq(recallCards.id, current.id))
    .returning();
  return row!;
}

/** Retire a card for good (a dropped leech). Never deleted, so its review history stays. */
export async function dropRecallCard(db: DB, idOrPrefix: string, now: Date): Promise<RecallCard> {
  const id = await resolveRecallCardId(db, idOrPrefix);
  const [row] = await db
    .update(recallCards)
    .set({ suspendedAt: now, droppedAt: now, leechAt: null, updatedAt: now })
    .where(eq(recallCards.id, id))
    .returning();
  if (!row) throw new Error("recall card not found");
  return row;
}

/** Replace a card with smaller ones (validated by the caller): the parts become new cards, the original is dropped. */
export async function splitRecallCard(db: DB, idOrPrefix: string, parts: Array<{ prompt: string; answer: string }>, now: Date): Promise<RecallCard[]> {
  const current = await getRecallCard(db, idOrPrefix);
  const clean = parts.map((p) => ({ prompt: p.prompt.trim().slice(0, 500), answer: p.answer.trim().slice(0, 1000) })).filter((p) => p.prompt && p.answer);
  if (clean.length < 2) throw new Error("a split needs at least 2 cards");
  const taken = new Set((await db.select({ lens: recallCards.lens }).from(recallCards).where(eq(recallCards.learningItemId, current.learningItemId))).map((r) => r.lens));
  const base = `split-${current.id.slice(0, 8)}`;
  const out: RecallCard[] = [];
  let n = 1;
  for (const p of clean) {
    while (taken.has(`${base}-${n}`)) n++;
    const lens = `${base}-${n}`;
    taken.add(lens);
    const [row] = await db
      .insert(recallCards)
      .values({ learningItemId: current.learningItemId, lens, ...p, ...fromFsrs((await fsrs()).newCard({ now })), dueAt: new Date(now.getTime() + FIRST_RECALL_MS), createdAt: now, updatedAt: now })
      .returning();
    out.push(row!);
  }
  await dropRecallCard(db, current.id, now);
  return out;
}

// ---------- After a miss: the takeaway, its source and one related note ----------
export interface MissedCardContext {
  cardId: string;
  itemId: string;
  itemTitle: string;
  url: string | null;
  takeaway: string | null;
  /** The nearest note by meaning, from stored vectors only (no model call); null when semantic memory is off. */
  related: { id: string; title: string; text: string } | null;
}

export async function missedCardContext(db: DB, idOrPrefix: string, semanticModel?: string | null): Promise<MissedCardContext> {
  const card = await getRecallCard(db, idOrPrefix);
  const [item] = await db.select().from(learningItems).where(eq(learningItems.id, card.learningItemId));
  if (!item) throw new Error("item not found");
  const hit = semanticModel ? (await relatedToItem(db, semanticModel, item.id).catch(() => []))[0] : undefined;
  return {
    cardId: card.id,
    itemId: item.id,
    itemTitle: item.title,
    url: item.url,
    takeaway: item.takeaway,
    related: hit ? { id: hit.refId, title: hit.title, text: hit.text.slice(0, 300) } : null,
  };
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
  /** Knowledge retained: the sum of recall probabilities over active cards (≈ how many you'd recall today). */
  retained: number;
  /** True retention: share of reviews in the last 30 days not rated "again"; null without reviews. */
  trueRetention: number | null;
  reviews30: number;
}

export interface RecallStatus {
  total: number;
  /** All due cards (ignores the daily cap). */
  due: number;
  suspended: number;
  /** Cards waiting for Rewrite / Split / Drop. */
  leeches: number;
  nextDueAt: Date | null;
  /** Mean retrievability over all reviewed, active cards. */
  retention: number | null;
  retained: number;
  trueRetention: number | null;
  reviews30: number;
  /** Daily review cap, cards reviewed today and how many more the cap allows. */
  dailyCap: number;
  reviewedToday: number;
  leftToday: number;
  /** The desired retention FSRS schedules for. */
  desiredRetention: number;
  tracks: TrackRetention[];
  /** Lowest-retrievability reviewed cards (the topics slipping most). */
  weakest: Array<{ id: string; itemTitle: string; trackTitle: string | null; retention: number; lapses: number }>;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const round2 = (x: number) => Math.round(x * 100) / 100;

export async function recallStatus(db: DB, now: Date): Promise<RecallStatus> {
  const settings = await recallSettings(db);
  const rows = await db
    .select({ card: recallCards, trackId: learningItems.trackId, trackTitle: learningTracks.title, itemTitle: learningItems.title })
    .from(recallCards)
    .innerJoin(learningItems, eq(learningItems.id, recallCards.learningItemId))
    .leftJoin(learningTracks, eq(learningTracks.id, learningItems.trackId));
  const reviews = await db
    .select({ rating: recallReviews.rating, trackId: learningItems.trackId })
    .from(recallReviews)
    .innerJoin(recallCards, eq(recallCards.id, recallReviews.cardId))
    .innerJoin(learningItems, eq(learningItems.id, recallCards.learningItemId))
    .where(and(gte(recallReviews.reviewedAt, new Date(now.getTime() - 30 * 86_400_000)), lte(recallReviews.reviewedAt, now)));
  const passRate = (list: typeof reviews) => (list.length ? list.filter((r) => r.rating > Rating.Again).length / list.length : null);

  const active = rows.filter((r) => !r.card.suspendedAt);
  const scored = await Promise.all(active.map(async (r) => ({ ...r, r: await recallRetrievability(r.card, now) })));
  const byTrack = new Map<string | null, typeof scored>();
  for (const s of scored) byTrack.set(s.trackId, [...(byTrack.get(s.trackId) ?? []), s]);
  const tracks: TrackRetention[] = [...byTrack.entries()].map(([trackId, list]) => {
    const rs = list.flatMap((x) => (x.r === null ? [] : [x.r]));
    const trackReviews = reviews.filter((r) => r.trackId === trackId);
    return {
      trackId,
      trackTitle: list[0]?.trackTitle ?? null,
      cards: list.length,
      reviewed: rs.length,
      due: list.filter((x) => x.card.dueAt <= now).length,
      retention: mean(rs),
      retained: round2(sum(rs)),
      trueRetention: passRate(trackReviews),
      reviews30: trackReviews.length,
    };
  });
  const reviewed = scored.filter((x): x is typeof x & { r: number } => x.r !== null);
  const upcoming = active.map((r) => r.card.dueAt).sort((a, b) => a.getTime() - b.getTime());
  const reviewedToday = await recallReviewedToday(db, now, settings.tz);
  return {
    total: rows.length,
    due: active.filter((r) => r.card.dueAt <= now).length,
    suspended: rows.length - active.length,
    leeches: rows.filter((r) => r.card.leechAt && r.card.suspendedAt && !r.card.droppedAt).length,
    nextDueAt: upcoming.find((d) => d > now) ?? null,
    retention: mean(reviewed.map((x) => x.r)),
    retained: round2(sum(reviewed.map((x) => x.r))),
    trueRetention: passRate(reviews),
    reviews30: reviews.length,
    dailyCap: settings.dailyCap,
    reviewedToday,
    leftToday: Math.max(0, settings.dailyCap - reviewedToday),
    desiredRetention: settings.retention,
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
