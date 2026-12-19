/**
 * Google Calendar connector: OAuth sign-in + windowed polling sync.
 * Two client types (see google-client.ts): the user's own Web client (redirect to Steward's public
 * address, public-url.ts) or the
 * project's shared Desktop client (Authorization Code + PKCE, loopback redirect).
 * Token refresh / invalid_grant handling follows nspady/google-calendar-mcp (MIT).
 */
import { calendar_v3, calendar as googleCalendar } from "@googleapis/calendar";
import { type DB, type CalendarAttendee, type CalendarEventInput, replaceCalendarWindow } from "@steward/core";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";
import { youtube as googleYoutube, type youtube_v3 } from "@googleapis/youtube";
import { isoDurationMinutes } from "./web.ts";
import type { Integration, IntegrationStore } from "./store.ts";
import {
  CALLBACK_PATH,
  type GoogleClientCreds,
  type GoogleSignIns,
  type PendingSignIn,
  RECONNECT_CLIENT_CHANGED,
  type SelectedGoogleClient,
  type TokenClient,
  loopbackRedirect,
  pkcePair,
  selectGoogleClient,
  tokenMatchesClient,
} from "./google-client.ts";

export const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
/** Opt-in (time-blocking): create/edit events only, no access to calendar settings or sharing. */
export const CALENDAR_WRITE_SCOPE = "https://www.googleapis.com/auth/calendar.events";
export const GOOGLE_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/calendar.readonly", YOUTUBE_SCOPE];

export interface GoogleConfig {
  /** The user's own OAuth client (Settings or GOOGLE_CLIENT_ID/SECRET). */
  clientId?: string;
  clientSecret?: string;
  /** The project's shared Desktop-app client, when this build has one (google-client.ts). */
  shared?: GoogleClientCreds | null;
  /** Steward's address when there's no request (public-url.ts `forBackground`); requests pass their own. */
  publicUrl: string;
  /** Steward's own port: the loopback redirect for the shared client when the dashboard is elsewhere. */
  port?: number;
  /** A public/unlisted playlist link or id to follow without signing in (config section `youtube`). */
  learnLaterPlaylist?: string;
}

interface GoogleCredentials {
  refresh_token: string;
}

/** The client Steward signs in with now: the user's own wins over the shared one. */
export const selectedGoogleClient = (c: GoogleConfig): SelectedGoogleClient | null => selectGoogleClient(c, c.shared);
export const googleConfigured = (c: GoogleConfig) => selectedGoogleClient(c) !== null;
/** The own client's redirect URI: `origin` (the address of the request, publicUrl.forRequest) or the background address. */
export const webRedirectUri = (c: GoogleConfig, origin?: string) => `${(origin ?? c.publicUrl).replace(/\/$/, "")}${CALLBACK_PATH}`;

function oauthFor(sel: SelectedGoogleClient, redirectUri?: string): OAuth2Client {
  return new OAuth2Client({ clientId: sel.clientId, clientSecret: sel.clientSecret, redirectUri });
}

function requireClient(c: GoogleConfig): SelectedGoogleClient {
  const sel = selectedGoogleClient(c);
  if (!sel) throw new Error("Google isn't configured: add your Google OAuth client under Connectors → Google Calendar");
  return sel;
}

/** Is the stored sign-in usable with the client Steward would use now? (Refresh tokens are bound to their client.) */
export function googleTokenMatches(c: GoogleConfig, integ: Pick<Integration, "meta"> | null | undefined): boolean {
  return tokenMatchesClient(integ?.meta.client as TokenClient | undefined, selectedGoogleClient(c));
}

export type SignInMode = "redirect" | "direct" | "paste";

/**
 * Start a sign-in. Own (Web) client: redirect to `origin`'s callback (the address the owner is using,
 * publicUrl.forRequest); the exact redirect is kept in the single-use state for the token exchange.
 * Shared (Desktop) client: PKCE and a loopback redirect; "direct" when the dashboard runs on this
 * machine (`requestHost`, from requestOrigin, is localhost), "paste" otherwise (the user pastes the
 * address the browser ends on).
 */
export function beginGoogleSignIn(
  c: GoogleConfig,
  signIns: GoogleSignIns,
  opts: { write?: boolean; requestHost?: string; origin?: string; nowMs: number },
): { url: string; mode: SignInMode; redirectUri: string; state: string } {
  const sel = requireClient(c);
  const write = Boolean(opts.write);
  const scope = write ? [...GOOGLE_SCOPES, CALENDAR_WRITE_SCOPE] : GOOGLE_SCOPES;
  const common = { access_type: "offline", prompt: "consent", scope, include_granted_scopes: true } as const; // consent: always a refresh token
  if (sel.kind === "own") {
    const redirectUri = webRedirectUri(c, opts.origin);
    const p = signIns.start({ kind: "own", clientId: sel.clientId, redirectUri, write }, opts.nowMs);
    return { url: oauthFor(sel, redirectUri).generateAuthUrl({ ...common, state: p.state }), mode: "redirect", redirectUri, state: p.state };
  }
  const { redirectUri, direct } = loopbackRedirect(opts.requestHost, c.port ?? 8080);
  const { verifier, challenge } = pkcePair();
  const p = signIns.start({ kind: "shared", clientId: sel.clientId, redirectUri, verifier, write }, opts.nowMs);
  const url = oauthFor(sel, redirectUri).generateAuthUrl({
    ...common,
    state: p.state,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: CodeChallengeMethod.S256,
  });
  return { url, mode: direct ? "direct" : "paste", redirectUri, state: p.state };
}

/** Swap the code for tokens (a fake in tests). */
export type TokenExchange = (
  sel: SelectedGoogleClient,
  req: { code: string; codeVerifier?: string; redirectUri: string },
) => Promise<{ refreshToken?: string | null; accessToken?: string | null; scope?: string | null; email?: string }>;

const googleExchange: TokenExchange = async (sel, req) => {
  const oauth = oauthFor(sel, req.redirectUri);
  const { tokens } = await oauth.getToken({ code: req.code, codeVerifier: req.codeVerifier, redirect_uri: req.redirectUri });
  const info = tokens.access_token ? await oauth.getTokenInfo(tokens.access_token).catch(() => null) : null;
  return { refreshToken: tokens.refresh_token, accessToken: tokens.access_token, scope: tokens.scope, email: info?.email };
};

/** Finish a sign-in started by `beginGoogleSignIn`. Remembers which client the token belongs to. */
export async function completeGoogleAuth(
  c: GoogleConfig,
  store: IntegrationStore,
  code: string,
  pending: Pick<PendingSignIn, "kind" | "clientId" | "redirectUri" | "verifier">,
  exchange: TokenExchange = googleExchange,
  now = new Date(),
): Promise<{ email?: string }> {
  const sel = requireClient(c);
  if (sel.kind !== pending.kind || sel.clientId !== pending.clientId) throw new Error("The Google client changed while you were signing in. Start again.");
  if (!code) throw new Error("Google returned no sign-in code. Start again.");
  const t = await exchange(sel, { code, codeVerifier: pending.verifier, redirectUri: pending.redirectUri });
  if (!t.refreshToken) throw new Error("Google returned no refresh token. Remove Steward's access in your Google account and try again.");
  await store.save("google", {
    credentials: { refresh_token: t.refreshToken } satisfies GoogleCredentials,
    meta: {
      email: t.email,
      calendars: ((await store.get("google"))?.meta.calendars as string[] | undefined) ?? ["primary"],
      scopes: t.scope?.split(" ") ?? [],
      client: { kind: sel.kind, clientId: sel.clientId } satisfies TokenClient,
      connectedAt: now.toISOString(),
      lastError: null,
    },
    status: "connected",
  });
  return { email: t.email };
}

/** An authorised client for the stored sign-in, or null. A token from another client is marked for reconnecting. */
async function authedOAuth(c: GoogleConfig, store: IntegrationStore, opts: { scope?: string } = {}): Promise<OAuth2Client | null> {
  const integ = await store.get<GoogleCredentials>("google");
  if (!integ?.credentials?.refresh_token || integ.status !== "connected") return null;
  const sel = selectedGoogleClient(c);
  if (!sel) return null;
  if (!googleTokenMatches(c, integ)) {
    await store.save("google", { status: "needs_reconnect", meta: { lastError: RECONNECT_CLIENT_CHANGED } });
    return null;
  }
  if (opts.scope && !((integ.meta.scopes as string[] | undefined) ?? []).includes(opts.scope)) return null;
  const oauth = oauthFor(sel);
  oauth.setCredentials({ refresh_token: integ.credentials.refresh_token });
  return oauth;
}

async function authedCalendar(c: GoogleConfig, store: IntegrationStore): Promise<calendar_v3.Calendar | null> {
  const oauth = await authedOAuth(c, store);
  return oauth ? googleCalendar({ version: "v3", auth: oauth }) : null;
}

export async function listGoogleCalendars(c: GoogleConfig, store: IntegrationStore) {
  const cal = await authedCalendar(c, store);
  if (!cal) return [];
  const res = await cal.calendarList.list({ minAccessRole: "reader" });
  return (res.data.items ?? []).map((i) => ({ id: i.id!, summary: i.summaryOverride ?? i.summary ?? i.id!, primary: Boolean(i.primary) }));
}

/**
 * Invitees for meeting prep and "last contact". The user's own entry keeps only self + their response
 * (never their address); others get `internal` when they share the user's email domain. Rooms and
 * other resources are left out. null = the event has no invitee list (a solo event).
 */
export function toAttendees(list: calendar_v3.Schema$EventAttendee[] | undefined): CalendarAttendee[] | null {
  if (!list?.length) return null;
  const selfDomain = list.find((a) => a.self)?.email?.split("@").pop()?.toLowerCase();
  return list
    .filter((a) => !a.resource)
    .slice(0, 50)
    .map((a): CalendarAttendee => {
      if (a.self) return { self: true, ...(a.responseStatus && { responseStatus: a.responseStatus }) };
      const email = a.email?.toLowerCase();
      return {
        ...(email && { email }),
        ...(a.displayName && { name: a.displayName.slice(0, 120) }),
        ...(a.organizer && { organizer: true }),
        ...(selfDomain && email?.endsWith(`@${selfDomain}`) && { internal: true }),
        ...(a.responseStatus && { responseStatus: a.responseStatus }),
      };
    });
}

export function toEvent(calendarId: string, e: calendar_v3.Schema$Event): CalendarEventInput | null {
  const allDay = Boolean(e.start?.date && !e.start?.dateTime);
  const start = e.start?.dateTime ?? (e.start?.date ? `${e.start.date}T00:00:00Z` : null);
  const end = e.end?.dateTime ?? (e.end?.date ? `${e.end.date}T00:00:00Z` : null);
  if (!e.id || !start || !end) return null;
  return {
    id: `${calendarId}:${e.id}`,
    calendarId,
    summary: e.summary ?? null,
    location: e.location ?? null,
    start: new Date(start),
    end: new Date(end),
    allDay,
    busy: e.transparency !== "transparent",
    status: e.status ?? "confirmed",
    attendees: toAttendees(e.attendees),
  };
}

/** Mirror [now-1d, now+14d] of the selected calendars. Returns the number of events stored. */
export async function syncGoogleCalendar(c: GoogleConfig, store: IntegrationStore, db: DB, now = new Date()): Promise<number> {
  const cal = await authedCalendar(c, store);
  if (!cal) return 0;
  const integ = await store.get("google");
  const calendars = (integ?.meta.calendars as string[] | undefined) ?? ["primary"];
  const from = new Date(now.getTime() - 86_400_000);
  const to = new Date(now.getTime() + 14 * 86_400_000);
  let total = 0;
  try {
    for (const calendarId of calendars) {
      const events: CalendarEventInput[] = [];
      let pageToken: string | undefined;
      do {
        const res = await cal.events.list({
          calendarId,
          timeMin: from.toISOString(),
          timeMax: to.toISOString(),
          singleEvents: true,
          showDeleted: false,
          maxResults: 250,
          pageToken,
        });
        for (const e of res.data.items ?? []) {
          const ev = toEvent(calendarId, e);
          if (ev && ev.status !== "cancelled") events.push(ev);
        }
        pageToken = res.data.nextPageToken ?? undefined;
      } while (pageToken);
      await replaceCalendarWindow(db, calendarId, from, to, events);
      total += events.length;
    }
    await store.save("google", { lastSyncAt: now, meta: { lastError: null } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // invalid_grant = the user revoked access or the token expired: surface it, stop retrying.
    const revoked = /invalid_grant/i.test(msg);
    await store.save("google", { status: revoked ? "needs_reconnect" : "connected", meta: { lastError: msg.slice(0, 300) } });
    if (!revoked) throw err;
  }
  return total;
}

// ---------- YouTube ----------
async function authedYoutube(c: GoogleConfig, store: IntegrationStore): Promise<youtube_v3.Youtube | null> {
  const oauth = await authedOAuth(c, store, { scope: YOUTUBE_SCOPE });
  return oauth ? googleYoutube({ version: "v3", auth: oauth }) : null;
}

/** Signed in with read-only YouTube access, on the client Steward uses now. */
export function youtubeAccountReady(c: GoogleConfig, integ: Pick<Integration, "status" | "meta"> | null | undefined): boolean {
  return (
    googleConfigured(c) &&
    integ?.status === "connected" &&
    ((integ.meta.scopes as string[] | undefined) ?? []).includes(YOUTUBE_SCOPE) &&
    googleTokenMatches(c, integ)
  );
}

export async function youtubeConnected(c: GoogleConfig, store: IntegrationStore): Promise<boolean> {
  return googleConfigured(c) && (await authedYoutube(c, store)) !== null;
}

export interface VideoInfo {
  id: string;
  title: string;
  channel: string | null;
  minutes: number | null;
  description: string | null;
}

export async function youtubeVideos(c: GoogleConfig, store: IntegrationStore, ids: string[]): Promise<VideoInfo[]> {
  const yt = await authedYoutube(c, store);
  if (!yt || ids.length === 0) return [];
  const res = await yt.videos.list({ part: ["snippet", "contentDetails"], id: ids.slice(0, 50) });
  return (res.data.items ?? []).map((v) => ({
    id: v.id!,
    title: v.snippet?.title ?? "YouTube video",
    channel: v.snippet?.channelTitle ?? null,
    minutes: isoDurationMinutes(v.contentDetails?.duration),
    description: v.snippet?.description?.slice(0, 500) ?? null,
  }));
}

/** Video ids in the user's playlist named like "Learn Later" (case-insensitive). */
export async function learnLaterVideoIds(c: GoogleConfig, store: IntegrationStore, name = /learn later/i): Promise<string[] | null> {
  const yt = await authedYoutube(c, store);
  if (!yt) return null;
  const lists = await yt.playlists.list({ part: ["snippet"], mine: true, maxResults: 50 });
  const playlist = lists.data.items?.find((p) => name.test(p.snippet?.title ?? ""));
  if (!playlist?.id) return [];
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = await yt.playlistItems.list({ part: ["contentDetails"], playlistId: playlist.id, maxResults: 50, pageToken });
    for (const it of page.data.items ?? []) if (it.contentDetails?.videoId) ids.push(it.contentDetails.videoId);
    pageToken = page.data.nextPageToken ?? undefined;
  } while (pageToken && ids.length < 500);
  return ids;
}

// ---------- Time-blocking (writes; only ever called by an approved request) ----------
export async function canWriteCalendar(c: GoogleConfig, store: IntegrationStore): Promise<boolean> {
  const integ = await store.get("google");
  return integ?.status === "connected" && ((integ.meta.scopes as string[] | undefined) ?? []).includes(CALENDAR_WRITE_SCOPE) && googleTokenMatches(c, integ);
}

export const CALENDAR_WRITE_HINT = "Steward can't write to your calendar yet: Connectors → Google Calendar → Enable time-blocking.";

/** The slice of the Calendar API the write path uses (a fake in tests). */
export type CalendarApi = Pick<calendar_v3.Calendar, "events">;

async function writableCalendar(c: GoogleConfig, store: IntegrationStore, api?: CalendarApi): Promise<CalendarApi> {
  if (!(await canWriteCalendar(c, store))) throw new Error(CALENDAR_WRITE_HINT);
  const cal = api ?? (await authedCalendar(c, store));
  if (!cal) throw new Error("Google Calendar isn't connected.");
  return cal;
}

export async function insertFocusBlocks(
  c: GoogleConfig,
  store: IntegrationStore,
  blocks: Array<{ title: string; start: string; end: string }>,
  approvalId: string,
  api?: CalendarApi,
): Promise<string> {
  const cal = await writableCalendar(c, store, api);
  const created: string[] = [];
  for (const b of blocks) {
    const res = await cal.events.insert({
      calendarId: "primary",
      requestBody: {
        summary: `🎯 ${b.title}`,
        description: "Focus block added by Steward after you approved it.",
        start: { dateTime: b.start },
        end: { dateTime: b.end },
        transparency: "opaque",
        extendedProperties: { private: { steward: "focus", approval: approvalId } },
      },
    });
    created.push(res.data.id ?? "?");
  }
  return `Added ${created.length} block${created.length > 1 ? "s" : ""} to Google Calendar.`;
}

export interface StewardEventInput {
  title: string;
  start: string; // ISO
  end: string; // ISO
  description?: string;
  location?: string;
}

/** One event the user asked for (appointment, a blocked morning), tagged as created by Steward. */
export async function insertStewardEvent(c: GoogleConfig, store: IntegrationStore, ev: StewardEventInput, approvalId: string, api?: CalendarApi): Promise<string> {
  const cal = await writableCalendar(c, store, api);
  await cal.events.insert({
    calendarId: "primary",
    requestBody: {
      summary: ev.title,
      description: [ev.description, "Added by Steward after you approved it."].filter(Boolean).join("\n\n"),
      ...(ev.location && { location: ev.location }),
      start: { dateTime: ev.start },
      end: { dateTime: ev.end },
      transparency: "opaque",
      extendedProperties: { private: { steward: "event", approval: approvalId } },
    },
  });
  return `Added "${ev.title}" to Google Calendar.`;
}

/** Steward's tag on events it created (focus blocks and approved events). */
const stewardTag = (e: calendar_v3.Schema$Event) => e.extendedProperties?.private?.steward ?? null;

/** Read one event from Google: whether Steward created it. null when it no longer exists or Google isn't connected. */
export async function stewardEventInfo(
  c: GoogleConfig,
  store: IntegrationStore,
  calendarId: string,
  eventId: string,
  api?: CalendarApi,
): Promise<{ stewardCreated: boolean } | null> {
  const cal = api ?? (await authedCalendar(c, store));
  if (!cal) return null;
  try {
    const res = await cal.events.get({ calendarId, eventId });
    if (res.data.status === "cancelled") return null;
    return { stewardCreated: stewardTag(res.data) !== null };
  } catch (err) {
    const e = err as { code?: number | string; status?: number; response?: { status?: number } };
    if ([e.code, e.status, e.response?.status].some((x) => x === 404 || x === 410 || x === "404" || x === "410")) return null;
    throw err;
  }
}

export interface StewardEventChange {
  calendarId: string;
  eventId: string;
  action: "move" | "delete";
  start?: string; // ISO, for move
  end?: string;
}

/** Move or delete an event, only if Steward created it (re-checked against Google at execution time). */
export async function changeStewardEvent(c: GoogleConfig, store: IntegrationStore, ch: StewardEventChange, api?: CalendarApi): Promise<string> {
  const cal = await writableCalendar(c, store, api);
  const { data } = await cal.events.get({ calendarId: ch.calendarId, eventId: ch.eventId });
  if (stewardTag(data) === null) throw new Error("That event wasn't created by Steward, so Steward won't change it.");
  const title = data.summary ?? "event";
  if (ch.action === "delete") {
    await cal.events.delete({ calendarId: ch.calendarId, eventId: ch.eventId });
    return `Removed "${title}" from Google Calendar.`;
  }
  if (!ch.start || !ch.end) throw new Error("A move needs a new start and end.");
  await cal.events.patch({ calendarId: ch.calendarId, eventId: ch.eventId, requestBody: { start: { dateTime: ch.start }, end: { dateTime: ch.end } } });
  return `Moved "${title}" on Google Calendar.`;
}

/** For the assistant's sync_calendar / calendar tools: sync now, or say why it can't. */
export async function syncCalendarNow(
  c: GoogleConfig,
  store: IntegrationStore,
  db: DB,
  now = new Date(),
): Promise<{ ok: true; events: number } | { ok: false; reason: string }> {
  if (!googleConfigured(c)) return { ok: false, reason: "Google isn't set up: add your Google OAuth client under Connectors → Google Calendar, then sign in." };
  const integ = await store.get("google");
  if (!integ?.credentials) return { ok: false, reason: "Google Calendar isn't connected: Connectors → Google Calendar → Sign in with Google." };
  if (integ.status !== "connected" || !googleTokenMatches(c, integ)) return { ok: false, reason: "Google needs reconnecting (access was revoked or expired): Connectors → Google Calendar → Reconnect." };
  const events = await syncGoogleCalendar(c, store, db, now);
  const after = await store.get("google");
  if (after?.status !== "connected") return { ok: false, reason: "Google needs reconnecting (access was revoked or expired): Connectors → Google Calendar → Reconnect." };
  return { ok: true, events };
}
