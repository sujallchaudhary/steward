/**
 * YouTube "Learn Later": new videos in the user's playlist become learning items (max 20 per run).
 * Two sources: a public/unlisted playlist link (its RSS feed, no sign-in) or, when signed in with
 * Google, the account's playlist named "Learn Later". Lengths come from the YouTube API when signed in;
 * otherwise they're unknown and estimated later.
 */
import type { ClaudeClient } from "@steward/brain";
import { type DB, learningItems } from "@steward/core";
import { inArray } from "drizzle-orm";
import type { Logger } from "pino";
import { captureLink } from "./capture.ts";
import { type GoogleConfig, type VideoInfo, learnLaterVideoIds, youtubeAccountReady, youtubeVideos } from "./integrations/google.ts";
import type { IntegrationStore } from "./integrations/store.ts";
import type { LinkMeta } from "./integrations/web.ts";
import { type FeedVideo, fetchPlaylistFeed } from "./integrations/youtube-feed.ts";

export const LEARN_LATER_MAX_PER_RUN = 20;

export interface LearnLaterDeps {
  db: DB;
  client?: ClaudeClient;
  google: GoogleConfig;
  store: IntegrationStore;
  log?: Logger;
  dailyBudgetUsd?: number;
  /** Tests: the playlist feed and the API lookups. */
  feed?: (playlistId: string) => Promise<FeedVideo[]>;
  videos?: (ids: string[]) => Promise<VideoInfo[]>;
}

/** Where Learn Later reads from right now: the pasted playlist, the signed-in account, or nowhere. */
export async function learnLaterSource(google: GoogleConfig, store: IntegrationStore): Promise<"playlist" | "account" | null> {
  if (google.learnLaterPlaylist) return "playlist";
  return youtubeAccountReady(google, await store.get("google")) ? "account" : null;
}

export async function syncLearnLater(deps: LearnLaterDeps): Promise<number> {
  const source = await learnLaterSource(deps.google, deps.store);
  if (!source) return 0;
  const fromFeed = new Map<string, FeedVideo>();
  let ids: string[];
  if (source === "playlist") {
    const videos = await (deps.feed ?? fetchPlaylistFeed)(deps.google.learnLaterPlaylist!);
    for (const v of videos) fromFeed.set(v.id, v);
    ids = videos.map((v) => v.id);
  } else {
    ids = (await learnLaterVideoIds(deps.google, deps.store)) ?? [];
  }
  if (!ids.length) return 0;
  const urlOf = (id: string) => `https://www.youtube.com/watch?v=${id}`;
  const known = new Set(
    (await deps.db.select({ url: learningItems.url }).from(learningItems).where(inArray(learningItems.url, ids.map(urlOf)))).map((r) => r.url),
  );
  const fresh = ids.filter((id) => !known.has(urlOf(id))).slice(0, LEARN_LATER_MAX_PER_RUN);
  if (!fresh.length) return 0;

  // Feed items: titles from the feed, lengths from the API when signed in (one batch call).
  let info = new Map<string, VideoInfo>();
  if (source === "playlist") {
    const lookup = deps.videos ?? ((list: string[]) => youtubeVideos(deps.google, deps.store, list));
    info = new Map((await lookup(fresh).catch(() => [] as VideoInfo[])).map((v) => [v.id, v]));
  }
  const metaFor = (id: string, url: string): LinkMeta => {
    const v = info.get(id);
    const f = fromFeed.get(id);
    return {
      url,
      title: v?.title ?? f?.title ?? "YouTube video",
      siteName: "YouTube",
      author: v?.channel ?? f?.channel ?? null,
      description: v?.description ?? null,
      type: "video",
      estMin: v?.minutes ?? null,
    };
  };

  let added = 0;
  for (const id of fresh) {
    const url = urlOf(id);
    await captureLink(
      {
        db: deps.db,
        client: deps.client,
        google: deps.google,
        store: deps.store,
        log: deps.log,
        dailyBudgetUsd: deps.dailyBudgetUsd,
        ...(source === "playlist" && { fetchMeta: async () => metaFor(id, url) }),
      },
      url,
      { source: "youtube" },
    );
    added++;
  }
  return added;
}
