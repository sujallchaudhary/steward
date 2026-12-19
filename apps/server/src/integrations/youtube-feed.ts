/**
 * YouTube "Learn Later" without signing in: a public or unlisted playlist, read through YouTube's
 * fixed RSS endpoint (https://www.youtube.com/feeds/videos.xml?playlist_id=…) via the SSRF-safe
 * fetcher. The feed lists the newest ~15 videos with titles; it has no durations (those come from the
 * signed-in API when available, otherwise they're estimated later).
 */
import { DOMParser } from "linkedom";
import { safeFetch } from "./web.ts";

/** Private lists: no feed, and only the owner can see them. */
const PRIVATE_LISTS = new Set(["WL", "LL", "LM"]);
/** Playlist (PL), uploads (UU), favourites (FL) and album (OLAK5uy_) ids; mixes (RD…) have no feed. */
const PLAYLIST_ID = /^(?:PL|UU|FL|OL)[A-Za-z0-9_-]{10,60}$/;
const YT_HOST = /^(?:(?:www|m|music)\.)?youtube\.com$|^youtu\.be$/i;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export class PlaylistLinkError extends Error {}

/** The playlist id in a YouTube link (or a bare id). Throws PlaylistLinkError with a fix-it message. */
export function playlistIdFrom(input: string): string {
  const raw = input.trim();
  let id = raw;
  if (/^https?:\/\//i.test(raw) || /^(?:www\.|m\.|music\.)?youtu(?:\.be|be\.com)\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
      throw new PlaylistLinkError("That isn't a valid link.");
    }
    if (!YT_HOST.test(url.hostname)) throw new PlaylistLinkError("Use a youtube.com playlist link.");
    id = url.searchParams.get("list") ?? "";
    if (!id) throw new PlaylistLinkError("That link has no playlist in it. Open the playlist on YouTube and copy its link (it contains list=…).");
  }
  if (PRIVATE_LISTS.has(id)) throw new PlaylistLinkError("Watch Later and Liked videos are private. Make a playlist, set it to Unlisted or Public, and paste its link.");
  if (!PLAYLIST_ID.test(id)) throw new PlaylistLinkError("That doesn't look like a YouTube playlist id.");
  return id;
}

/** Fixed host and path; only the validated id varies. */
export const playlistFeedUrl = (id: string) => `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlistIdFrom(id))}`;

export interface FeedVideo {
  id: string;
  title: string;
  channel: string | null;
}

interface El {
  textContent: string | null;
  querySelectorAll(sel: string): Iterable<El>;
  getElementsByTagName(name: string): ArrayLike<El>;
  getAttribute(name: string): string | null;
}

const text = (el: El | undefined) => el?.textContent?.replace(/\s+/g, " ").trim() || null;

/** Videos in a playlist feed (Atom), newest first as YouTube lists them. */
export function parsePlaylistFeed(xml: string): { title: string | null; videos: FeedVideo[] } {
  const doc = new DOMParser().parseFromString(xml, "text/xml") as unknown as El;
  const feedTitle = [...doc.getElementsByTagName("title") as unknown as El[]][0];
  const videos: FeedVideo[] = [];
  const seen = new Set<string>();
  for (const e of [...doc.getElementsByTagName("entry") as unknown as El[]]) {
    const raw = text(e.getElementsByTagName("yt:videoId")[0]) ?? text(e.getElementsByTagName("id")[0])?.replace(/^yt:video:/, "") ?? "";
    if (!VIDEO_ID.test(raw) || seen.has(raw)) continue;
    seen.add(raw);
    const author = e.getElementsByTagName("author")[0];
    videos.push({
      id: raw,
      title: (text(e.getElementsByTagName("title")[0]) ?? "YouTube video").slice(0, 300),
      channel: author ? text(author.getElementsByTagName("name")[0]) : null,
    });
  }
  return { title: text(feedTitle), videos };
}

/** Fetch and parse the playlist's feed. A private or deleted playlist answers 404. */
export async function fetchPlaylistFeed(playlistId: string, fetcher: typeof safeFetch = safeFetch): Promise<FeedVideo[]> {
  let res;
  try {
    res = await fetcher(playlistFeedUrl(playlistId), { accept: /xml/i });
  } catch (err) {
    if (/HTTP 404/.test(String(err))) throw new Error("YouTube couldn't find that playlist. Make sure it's Unlisted or Public, not Private.");
    throw err;
  }
  if (!res.body) throw new Error("YouTube didn't return a playlist feed.");
  return parsePlaylistFeed(res.body).videos;
}
