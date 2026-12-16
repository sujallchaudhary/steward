/**
 * Learning OS: tracks (with roadmap milestones) and a WIP-limited queue of things to learn from.
 * Limits are the point: at most 3 active tracks and 5 queued items per track. Everything else
 * waits in the backlog, so the queue never becomes another feed to scroll.
 */
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import {
  type LearningItemStatus,
  type LearningItemType,
  type RoadmapMilestone,
  learningItems,
  learningTracks,
} from "../db/schema.ts";
import { resolveGoalId, touchGoal } from "./goals.ts";
import { resolveId } from "./ids.ts";
import { upsertRecallCard } from "./recall.ts";

export type Track = typeof learningTracks.$inferSelect;
export type LearningItem = typeof learningItems.$inferSelect;

export const MAX_ACTIVE_TRACKS = 3;
export const MAX_QUEUED_PER_TRACK = 5;

// ---------- URLs ----------
const TRACKING_PARAMS = /^(utm_\w+|fbclid|gclid|mc_cid|mc_eid|ref|ref_src|si|igshid|feature|s)$/i;

export function youtubeId(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^(www\.|m\.|music\.)/, "");
    if (host === "youtu.be") return u.pathname.slice(1).split("/")[0] || null;
    if (host === "youtube.com") {
      if (u.pathname === "/watch") return u.searchParams.get("v");
      const m = u.pathname.match(/^\/(shorts|live|embed)\/([\w-]{6,})/);
      if (m) return m[2]!;
    }
  } catch {}
  return null;
}

/** Canonical form for de-duplication: no tracking params, no fragment, canonical YouTube URL. */
export function normalizeUrl(input: string): string {
  const yt = youtubeId(input);
  if (yt) return `https://www.youtube.com/watch?v=${yt}`;
  const u = new URL(input);
  u.hash = "";
  for (const k of [...u.searchParams.keys()]) if (TRACKING_PARAMS.test(k)) u.searchParams.delete(k);
  u.hostname = u.hostname.toLowerCase();
  return u.toString();
}

// ---------- Tracks ----------
export async function listTracks(db: DB, statuses: Track["status"][] = ["active"]): Promise<Track[]> {
  return db.select().from(learningTracks).where(inArray(learningTracks.status, statuses)).orderBy(asc(learningTracks.createdAt));
}

export const resolveTrackId = (db: DB, idOrPrefix: string) => resolveId(db, learningTracks, learningTracks.id, idOrPrefix);

export async function createTrack(
  db: DB,
  input: { title: string; why?: string | null; goalId?: string | null; milestones?: string[] },
): Promise<Track> {
  const active = await listTracks(db, ["active"]);
  if (active.length >= MAX_ACTIVE_TRACKS) {
    throw new Error(
      `You already have ${MAX_ACTIVE_TRACKS} active tracks (${active.map((t) => t.title).join(", ")}). Pause or finish one first: focus beats breadth.`,
    );
  }
  const [row] = await db
    .insert(learningTracks)
    .values({
      title: input.title,
      why: input.why ?? null,
      goalId: input.goalId ? await resolveGoalId(db, input.goalId) : null,
      roadmap: (input.milestones ?? []).map((title) => ({ title, done: false })),
    })
    .returning();
  return row!;
}

export interface TrackPatch {
  title?: string;
  why?: string | null;
  status?: Track["status"];
  goalId?: string | null;
  /** Replace the whole roadmap (titles; done flags are kept for titles that still exist). */
  milestones?: string[];
  addMilestones?: string[];
  /** 0-based indexes. */
  completeMilestones?: number[];
  reopenMilestones?: number[];
}

export async function updateTrack(db: DB, idOrPrefix: string, patch: TrackPatch): Promise<Track> {
  const id = await resolveTrackId(db, idOrPrefix);
  const [current] = await db.select().from(learningTracks).where(eq(learningTracks.id, id));
  if (!current) throw new Error("track not found");
  if (patch.status === "active" && current.status !== "active" && (await listTracks(db)).length >= MAX_ACTIVE_TRACKS) {
    throw new Error(`Already ${MAX_ACTIVE_TRACKS} active tracks. Pause one first.`);
  }
  let roadmap: RoadmapMilestone[] = current.roadmap;
  if (patch.milestones) {
    const done = new Set(roadmap.filter((m) => m.done).map((m) => m.title));
    const next = patch.milestones;
    roadmap = next.map((title) => ({ title, done: done.has(title) }));
    // Items are linked by index: follow each milestone to its new position (or unlink it if it's gone).
    for (const [i, m] of current.roadmap.entries()) {
      const j = next.indexOf(m.title);
      if (j === i) continue;
      await db
        .update(learningItems)
        .set({ milestoneIndex: j >= 0 ? j : null })
        .where(and(eq(learningItems.trackId, id), eq(learningItems.milestoneIndex, i)));
    }
  }
  if (patch.addMilestones) roadmap = [...roadmap, ...patch.addMilestones.map((title) => ({ title, done: false }))];
  for (const i of patch.completeMilestones ?? []) if (roadmap[i]) roadmap[i] = { ...roadmap[i]!, done: true };
  for (const i of patch.reopenMilestones ?? []) if (roadmap[i]) roadmap[i] = { ...roadmap[i]!, done: false };
  const [row] = await db
    .update(learningTracks)
    .set({
      ...(patch.title !== undefined && { title: patch.title }),
      ...(patch.why !== undefined && { why: patch.why }),
      ...(patch.status !== undefined && { status: patch.status }),
      ...(patch.goalId !== undefined && { goalId: patch.goalId ? await resolveGoalId(db, patch.goalId) : null }),
      roadmap,
    })
    .where(eq(learningTracks.id, id))
    .returning();
  return row!;
}

// ---------- Milestones ----------
/** The track's current milestone: the first one not done (null without a roadmap or when all are done). */
export function currentMilestoneIndex(roadmap: RoadmapMilestone[]): number | null {
  const i = roadmap.findIndex((m) => !m.done);
  return i >= 0 ? i : null;
}

async function defaultMilestone(db: DB, trackId: string | null): Promise<number | null> {
  if (!trackId) return null;
  const [t] = await db.select({ roadmap: learningTracks.roadmap }).from(learningTracks).where(eq(learningTracks.id, trackId));
  return t ? currentMilestoneIndex(t.roadmap) : null;
}

async function openForMilestone(db: DB, trackId: string, index: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(learningItems)
    .where(and(eq(learningItems.trackId, trackId), eq(learningItems.milestoneIndex, index), inArray(learningItems.status, ["queued", "in_progress"])));
  return row?.n ?? 0;
}

export interface MilestoneRef {
  trackId: string;
  trackTitle: string;
  index: number;
  title: string;
}

/**
 * After an item is finished: is its milestone ready to close? True when the item is done, its
 * milestone is still open on an active track, and nothing else queued or in progress serves it.
 */
export async function milestoneReadyToClose(db: DB, itemIdOrPrefix: string): Promise<MilestoneRef | null> {
  const id = await resolveItemId(db, itemIdOrPrefix);
  const [item] = await db.select().from(learningItems).where(eq(learningItems.id, id));
  if (!item || item.status !== "done" || !item.trackId || item.milestoneIndex === null) return null;
  const [t] = await db.select().from(learningTracks).where(eq(learningTracks.id, item.trackId));
  const m = t?.roadmap[item.milestoneIndex];
  if (!t || t.status !== "active" || !m || m.done) return null;
  if ((await openForMilestone(db, t.id, item.milestoneIndex)) > 0) return null;
  return { trackId: t.id, trackTitle: t.title, index: item.milestoneIndex, title: m.title };
}

export interface MilestoneCompletion {
  track: Track;
  completed: { index: number; title: string };
  /** The milestone now current, with how many items are queued for it (unlinked queued items count too). */
  next: { index: number; title: string; queued: number } | null;
}

/** Tick a milestone done and report what's next (so the caller can say when nothing is queued for it). */
export async function completeMilestone(db: DB, trackRef: string, index: number): Promise<MilestoneCompletion> {
  const before = await db.select().from(learningTracks).where(eq(learningTracks.id, await resolveTrackId(db, trackRef)));
  const m = before[0]?.roadmap[index];
  if (!m) throw new Error("milestone not found");
  const track = await updateTrack(db, trackRef, { completeMilestones: [index] });
  const ni = currentMilestoneIndex(track.roadmap);
  if (ni === null) return { track, completed: { index, title: m.title }, next: null };
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(learningItems)
    .where(
      and(
        eq(learningItems.trackId, track.id),
        inArray(learningItems.status, ["queued", "in_progress"]),
        sql`(${learningItems.milestoneIndex} = ${ni} or ${learningItems.milestoneIndex} is null)`,
      ),
    );
  return { track, completed: { index, title: m.title }, next: { index: ni, title: track.roadmap[ni]!.title, queued: row?.n ?? 0 } };
}

// ---------- Items ----------
export const resolveItemId = (db: DB, idOrPrefix: string) => resolveId(db, learningItems, learningItems.id, idOrPrefix);

async function queuedCount(db: DB, trackId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(learningItems)
    .where(and(eq(learningItems.trackId, trackId), inArray(learningItems.status, ["queued", "in_progress"])));
  return row?.n ?? 0;
}

export interface LearningItemInput {
  url?: string | null;
  title: string;
  type?: LearningItemType;
  estMin?: number | null;
  trackId?: string | null;
  source?: string;
  author?: string | null;
  siteName?: string | null;
  description?: string | null;
  note?: string | null;
  reason?: string | null;
  /** Roadmap milestone it serves. Defaults to the track's current milestone. */
  milestoneIndex?: number | null;
  /** Force a status (e.g. "suggested" for recommendations). Otherwise: queued if there's room, else backlog. */
  status?: LearningItemStatus;
}

export interface AddResult {
  item: LearningItem;
  duplicate: boolean;
  placement: LearningItemStatus;
}

export async function addLearningItem(db: DB, input: LearningItemInput, now = new Date()): Promise<AddResult> {
  const url = input.url ? normalizeUrl(input.url) : null;
  if (url) {
    const [existing] = await db.select().from(learningItems).where(eq(learningItems.url, url));
    if (existing) return { item: existing, duplicate: true, placement: existing.status };
  }
  const trackId = input.trackId ? await resolveTrackId(db, input.trackId) : null;
  const status: LearningItemStatus =
    input.status ?? (trackId && (await queuedCount(db, trackId)) < MAX_QUEUED_PER_TRACK ? "queued" : "backlog");
  const [item] = await db
    .insert(learningItems)
    .values({
      url,
      title: input.title.slice(0, 300),
      type: input.type ?? "other",
      estMin: input.estMin ?? null,
      trackId,
      source: input.source ?? "chat",
      author: input.author?.slice(0, 200) ?? null,
      siteName: input.siteName?.slice(0, 120) ?? null,
      description: input.description?.slice(0, 600) ?? null,
      note: input.note?.slice(0, 600) ?? null,
      reason: input.reason?.slice(0, 600) ?? null,
      milestoneIndex: input.milestoneIndex !== undefined ? (trackId ? input.milestoneIndex : null) : await defaultMilestone(db, trackId),
      status,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return { item: item!, duplicate: false, placement: status };
}

export interface LearningItemPatch {
  status?: LearningItemStatus;
  trackId?: string | null;
  takeaway?: string | null;
  rating?: number | null;
  estMin?: number | null;
  type?: LearningItemType;
  title?: string;
  note?: string | null;
  /** Defaults to the new track's current milestone when the track changes. */
  milestoneIndex?: number | null;
  sessionGoal?: string | null;
  checkQuestions?: string[];
  recallQuestion?: string | null;
}

export async function updateLearningItem(db: DB, idOrPrefix: string, patch: LearningItemPatch, now = new Date()): Promise<LearningItem> {
  const id = await resolveItemId(db, idOrPrefix);
  const [current] = await db.select().from(learningItems).where(eq(learningItems.id, id));
  if (!current) throw new Error("item not found");
  const trackId = patch.trackId === undefined ? current.trackId : patch.trackId ? await resolveTrackId(db, patch.trackId) : null;
  const milestoneIndex = !trackId
    ? null
    : patch.milestoneIndex !== undefined
      ? patch.milestoneIndex
      : trackId !== current.trackId
        ? await defaultMilestone(db, trackId)
        : current.milestoneIndex;

  // WIP limit: entering the active queue needs room on that track.
  const entering = patch.status && ["queued", "in_progress"].includes(patch.status) && !["queued", "in_progress"].includes(current.status);
  if (entering && trackId && (await queuedCount(db, trackId)) >= MAX_QUEUED_PER_TRACK) {
    throw new Error(`That track's queue is full (${MAX_QUEUED_PER_TRACK}). Finish or drop something first.`);
  }
  const [row] = await db
    .update(learningItems)
    .set({
      ...patch,
      trackId,
      milestoneIndex,
      ...(patch.status === "in_progress" && !current.startedAt && { startedAt: now }),
      ...(patch.status === "done" && { finishedAt: now }),
      updatedAt: now,
    })
    .where(eq(learningItems.id, id))
    .returning();

  // Finishing or dropping frees a slot: pull the oldest backlog item of that track into the queue.
  if (row && trackId && (patch.status === "done" || patch.status === "dropped") && ["queued", "in_progress"].includes(current.status)) {
    const [next] = await db
      .select()
      .from(learningItems)
      .where(and(eq(learningItems.trackId, trackId), eq(learningItems.status, "backlog")))
      .orderBy(asc(learningItems.createdAt))
      .limit(1);
    if (next) await db.update(learningItems).set({ status: "queued", updatedAt: now }).where(eq(learningItems.id, next.id));
  }
  // A saved takeaway becomes (or updates) the item's spaced-recall card.
  // A session's check question (recall_question) becomes the card's question when there is one.
  const takeawayChanged = Boolean(patch.takeaway?.trim() && patch.takeaway !== current.takeaway);
  const newQuestion = Boolean(patch.recallQuestion?.trim() && (row?.takeaway ?? "").trim());
  if (row && (takeawayChanged || newQuestion)) {
    await upsertRecallCard(db, id, { ...(takeawayChanged && { answer: patch.takeaway! }), prompt: row.recallQuestion ?? undefined }, now);
  }
  if (row && patch.status === "done" && trackId) {
    const [t] = await db.select().from(learningTracks).where(eq(learningTracks.id, trackId));
    if (t?.goalId) await touchGoal(db, t.goalId, now);
  }
  return row!;
}

export async function listLearningItems(
  db: DB,
  filter: { statuses?: LearningItemStatus[]; trackId?: string | null; limit?: number } = {},
): Promise<LearningItem[]> {
  const conds = [inArray(learningItems.status, filter.statuses ?? ["in_progress", "queued"])];
  if (filter.trackId) conds.push(eq(learningItems.trackId, await resolveTrackId(db, filter.trackId)));
  if (filter.trackId === null) conds.push(isNull(learningItems.trackId));
  return db
    .select()
    .from(learningItems)
    .where(and(...conds))
    .orderBy(sql`case ${learningItems.status} when 'in_progress' then 0 when 'queued' then 1 else 2 end`, asc(learningItems.createdAt))
    .limit(filter.limit ?? 100);
}

/** The next thing to learn: what's in progress, else the oldest queued item (optionally fitting `minutes`). */
export async function nextLearningItem(db: DB, minutes?: number): Promise<LearningItem | null> {
  const items = await listLearningItems(db, { limit: 30 });
  return items.find((i) => i.status === "in_progress") ?? items.find((i) => !minutes || !i.estMin || i.estMin <= minutes) ?? null;
}

export interface LearningOverview {
  tracks: Array<
    Track & {
      queued: number;
      backlog: number;
      doneThisWeek: number;
      lastProgressAt: Date | null;
      currentMilestone: number | null;
      /** Per roadmap milestone (same order): items queued/in progress and finished for it. */
      milestoneItems: Array<{ open: number; done: number }>;
    }
  >;
  inProgress: LearningItem[];
  awaitingTakeaway: LearningItem[];
  untriaged: number;
  staleBacklog: number;
  suggested: number;
  finishedThisWeek: number;
}

export async function learningOverview(db: DB, now: Date): Promise<LearningOverview> {
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const [tracks, items] = await Promise.all([listTracks(db, ["active"]), db.select().from(learningItems)]);
  const progressAt = (i: LearningItem) => i.finishedAt ?? i.startedAt ?? null;
  return {
    tracks: tracks.map((t) => {
      const mine = items.filter((i) => i.trackId === t.id);
      const last = mine.map(progressAt).filter((d): d is Date => Boolean(d)).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
      return {
        ...t,
        queued: mine.filter((i) => i.status === "queued" || i.status === "in_progress").length,
        backlog: mine.filter((i) => i.status === "backlog").length,
        doneThisWeek: mine.filter((i) => i.status === "done" && i.finishedAt && i.finishedAt >= weekAgo).length,
        lastProgressAt: last,
        currentMilestone: currentMilestoneIndex(t.roadmap),
        milestoneItems: t.roadmap.map((_, mi) => {
          const linked = mine.filter((i) => i.milestoneIndex === mi);
          return {
            open: linked.filter((i) => i.status === "queued" || i.status === "in_progress").length,
            done: linked.filter((i) => i.status === "done").length,
          };
        }),
      };
    }),
    inProgress: items.filter((i) => i.status === "in_progress"),
    awaitingTakeaway: items.filter((i) => i.status === "done" && !i.takeaway && i.finishedAt && i.finishedAt.getTime() > now.getTime() - 2 * 86_400_000),
    untriaged: items.filter((i) => i.status === "backlog" && !i.trackId).length,
    staleBacklog: items.filter((i) => i.status === "backlog" && i.createdAt.getTime() < now.getTime() - 30 * 86_400_000).length,
    suggested: items.filter((i) => i.status === "suggested").length,
    finishedThisWeek: items.filter((i) => i.status === "done" && i.finishedAt && i.finishedAt >= weekAgo).length,
  };
}

/** For the chat snapshot: items in progress (with their session goal) and finished ones still awaiting a takeaway. */
export async function learningSessionState(db: DB, now: Date): Promise<{ inProgress: LearningItem[]; awaitingTakeaway: LearningItem[] }> {
  const [inProgress, awaitingTakeaway] = await Promise.all([
    db.select().from(learningItems).where(eq(learningItems.status, "in_progress")).orderBy(desc(learningItems.startedAt)).limit(3),
    db
      .select()
      .from(learningItems)
      .where(and(eq(learningItems.status, "done"), isNull(learningItems.takeaway), gte(learningItems.finishedAt, new Date(now.getTime() - 2 * 86_400_000))))
      .orderBy(desc(learningItems.finishedAt))
      .limit(3),
  ]);
  return { inProgress, awaitingTakeaway };
}

export async function recentTakeaways(db: DB, limit = 20) {
  return db
    .select()
    .from(learningItems)
    .where(and(eq(learningItems.status, "done"), sql`${learningItems.takeaway} is not null`))
    .orderBy(desc(learningItems.finishedAt))
    .limit(limit);
}

/** Items finished in [from, to) (for reviews). */
export async function finishedBetween(db: DB, from: Date, to: Date) {
  return db
    .select()
    .from(learningItems)
    .where(and(eq(learningItems.status, "done"), gte(learningItems.finishedAt, from), lt(learningItems.finishedAt, to)));
}
