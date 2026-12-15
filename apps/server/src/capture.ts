/**
 * Saving links to learn from (share sheet → Telegram, dashboard, agent, YouTube playlist).
 * Metadata is fetched safely (see integrations/web.ts); the track is guessed cheaply; the WIP
 * limit decides queue vs backlog. No Opus call on this path.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { assignTrack } from "@steward/brain";
import { type AddResult, type DB, addLearningItem, learningItems, listTracks, normalizeUrl, youtubeId } from "@steward/core";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import { type GoogleConfig, youtubeVideos } from "./integrations/google.ts";
import type { IntegrationStore } from "./integrations/store.ts";
import { BlockedUrlError, type LinkMeta, extractMeta, inferType, safeFetch } from "./integrations/web.ts";

export interface CaptureDeps {
  db: DB;
  client?: Anthropic;
  google?: GoogleConfig;
  store?: IntegrationStore;
  log?: Logger;
  dailyBudgetUsd?: number;
  /** For tests: replace network metadata lookup. */
  fetchMeta?: (url: string) => Promise<LinkMeta>;
}

export const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;

async function youtubeMeta(deps: CaptureDeps, url: string, id: string): Promise<LinkMeta> {
  if (deps.google && deps.store) {
    const [v] = await youtubeVideos(deps.google, deps.store, [id]).catch(() => []);
    if (v) return { url, title: v.title, siteName: "YouTube", author: v.channel, description: v.description, type: "video", estMin: v.minutes };
  }
  // No YouTube access: oEmbed gives title + channel (no duration).
  const o = await safeFetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`);
  const data = JSON.parse(o.body || "{}") as { title?: string; author_name?: string };
  return { url, title: data.title ?? "YouTube video", siteName: "YouTube", author: data.author_name ?? null, description: null, type: "video", estMin: null };
}

export async function linkMeta(deps: CaptureDeps, url: string): Promise<LinkMeta> {
  if (deps.fetchMeta) return deps.fetchMeta(url);
  const yt = youtubeId(url);
  if (yt) return youtubeMeta(deps, url, yt);
  const page = await safeFetch(url);
  if (!page.body) {
    const name = decodeURIComponent(new URL(page.url).pathname.split("/").pop() || new URL(page.url).hostname);
    return { url: page.url, title: name, siteName: new URL(page.url).hostname, author: null, description: null, type: inferType(page.url, page.contentType), estMin: null };
  }
  return extractMeta(page.body, page.url, page.contentType);
}

export interface Captured extends AddResult {
  trackTitle: string | null;
  blocked?: string;
}

export async function captureLink(
  deps: CaptureDeps,
  rawUrl: string,
  opts: { note?: string | null; source: string; trackId?: string | null; now?: Date } = { source: "chat" },
): Promise<Captured> {
  const now = opts.now ?? new Date();
  const url = normalizeUrl(rawUrl);
  const [existing] = await deps.db.select().from(learningItems).where(eq(learningItems.url, url));
  if (existing) return { item: existing, duplicate: true, placement: existing.status, trackTitle: null };

  let meta: LinkMeta;
  let blocked: string | undefined;
  try {
    meta = await linkMeta(deps, url);
  } catch (err) {
    if (err instanceof BlockedUrlError || (err as { code?: string }).code === "EBLOCKED") blocked = (err as Error).message;
    deps.log?.debug({ err: String(err), url }, "metadata fetch failed");
    const u = new URL(url);
    meta = { url, title: `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`, siteName: u.hostname, author: null, description: null, type: inferType(url), estMin: null };
  }

  const tracks = await listTracks(deps.db, ["active"]);
  const trackId =
    opts.trackId ??
    (deps.client
      ? await assignTrack({ db: deps.db, client: deps.client, dailyBudgetUsd: deps.dailyBudgetUsd, now: () => now }, { ...meta, note: opts.note }, tracks)
      : null);
  const result = await addLearningItem(
    deps.db,
    {
      url,
      title: meta.title,
      type: meta.type,
      estMin: meta.estMin,
      author: meta.author,
      siteName: meta.siteName,
      description: meta.description,
      note: opts.note,
      trackId,
      source: opts.source,
    },
    now,
  );
  return { ...result, trackTitle: tracks.find((t) => t.id === trackId)?.title ?? null, blocked };
}
