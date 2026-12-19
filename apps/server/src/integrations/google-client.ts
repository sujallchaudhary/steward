/**
 * Which Google OAuth client Steward signs in with, and the pieces of the installed-app flow
 * (Authorization Code + PKCE, loopback redirect) used with the shared client.
 *
 * The shared client is a Google "Desktop app" OAuth client. Google documents installed-app clients
 * as not confidential (the secret can't be kept secret in a distributed app), so its id and secret
 * may ship in this open-source repo. Security comes from PKCE, the single-use `state` and the
 * loopback redirect, not from the secret. See docs/google-oauth-setup.md for how the maintainer
 * creates it.
 *
 * Precedence: the user's own client (Settings or GOOGLE_CLIENT_ID/SECRET) wins; otherwise the
 * shared one, when this build has it.
 */
import { createHash, randomBytes } from "node:crypto";

/**
 * The project's shared Desktop-app client. Left empty in the source on purpose: the maintainer fills
 * these in (or the release build passes STEWARD_GOOGLE_SHARED_CLIENT_ID / _SECRET), see
 * docs/google-oauth-setup.md. Empty = no "Sign in with Google" without your own client.
 */
export const SHARED_GOOGLE_CLIENT_ID = "";
export const SHARED_GOOGLE_CLIENT_SECRET = "";

export interface GoogleClientCreds {
  clientId: string;
  clientSecret: string;
}

export type GoogleClientKind = "own" | "shared";

export interface SelectedGoogleClient extends GoogleClientCreds {
  kind: GoogleClientKind;
}

/** The shared client from the environment (build or runtime), else the constants above. null = none. */
export function sharedGoogleClient(env: Record<string, string | undefined> = process.env): GoogleClientCreds | null {
  const clientId = (env.STEWARD_GOOGLE_SHARED_CLIENT_ID || SHARED_GOOGLE_CLIENT_ID).trim();
  const clientSecret = (env.STEWARD_GOOGLE_SHARED_CLIENT_SECRET || SHARED_GOOGLE_CLIENT_SECRET).trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** The user's own client (both halves set) wins; otherwise the shared one; otherwise none. */
export function selectGoogleClient(own: { clientId?: string; clientSecret?: string }, shared: GoogleClientCreds | null | undefined): SelectedGoogleClient | null {
  if (own.clientId && own.clientSecret) return { kind: "own", clientId: own.clientId, clientSecret: own.clientSecret };
  if (shared?.clientId && shared.clientSecret) return { kind: "shared", ...shared };
  return null;
}

/** Which client a stored refresh token was issued to (refresh tokens only work with that client). */
export interface TokenClient {
  kind: GoogleClientKind;
  clientId: string;
}

/**
 * Does the stored token belong to the client Steward would use now? Tokens saved before this was
 * tracked came from the user's own client (the only kind there was), whatever its id.
 */
export function tokenMatchesClient(stored: TokenClient | undefined, current: SelectedGoogleClient | null): boolean {
  if (!current) return false;
  if (!stored) return current.kind === "own";
  return stored.kind === current.kind && stored.clientId === current.clientId;
}

export const RECONNECT_CLIENT_CHANGED = "Steward now signs in with a different Google client, so the old sign-in can't be used. Sign in with Google again.";

// ---------- PKCE + single-use state ----------

export const SIGN_IN_TTL_MS = 15 * 60_000;
export const CALLBACK_PATH = "/connectors/google/callback";

/** RFC 7636: a 43-char verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export interface PendingSignIn {
  state: string;
  kind: GoogleClientKind;
  clientId: string;
  /** Exactly the redirect_uri sent to Google (the token exchange must repeat it). */
  redirectUri: string;
  /** PKCE verifier (shared client only). */
  verifier?: string;
  write: boolean;
  expiresAt: number;
}

/**
 * Sign-ins in progress, in memory (single user, single process; a restart just means "start again").
 * Each `state` is random, expires after 15 minutes and can be taken once.
 */
export class GoogleSignIns {
  private pending = new Map<string, PendingSignIn>();

  start(p: Omit<PendingSignIn, "state" | "expiresAt">, nowMs: number): PendingSignIn {
    for (const [k, v] of this.pending) if (v.expiresAt < nowMs) this.pending.delete(k);
    while (this.pending.size >= 20) this.pending.delete(this.pending.keys().next().value as string);
    const entry: PendingSignIn = { ...p, state: randomBytes(24).toString("base64url"), expiresAt: nowMs + SIGN_IN_TTL_MS };
    this.pending.set(entry.state, entry);
    return entry;
  }

  /** Is this a live state? (Doesn't consume it.) */
  has(state: string, nowMs: number): boolean {
    const p = this.pending.get(state);
    return Boolean(p && p.expiresAt >= nowMs);
  }

  /** The sign-in for this state, once. Expired or unknown = null. */
  take(state: string, nowMs: number): PendingSignIn | null {
    const p = this.pending.get(state);
    if (!p) return null;
    this.pending.delete(state);
    return p.expiresAt >= nowMs ? p : null;
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
export const isLoopbackHost = (hostname: string) => LOOPBACK_HOSTS.has(hostname.toLowerCase());

/**
 * Redirect for the Desktop client. When the dashboard itself is open on this machine (its address is
 * localhost/127.0.0.1), Google sends the browser straight back to Steward on that same address, so the
 * session cookie comes along. Otherwise it goes to 127.0.0.1 on Steward's port, which won't load on the
 * user's device: they paste that address into the dashboard instead.
 */
export function loopbackRedirect(requestHost: string | undefined, port: number): { redirectUri: string; direct: boolean } {
  const host = (requestHost ?? "").trim().toLowerCase();
  const m = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/.exec(host);
  if (m) return { redirectUri: `http://${m[1]}${m[2] ? `:${m[2]}` : ""}${CALLBACK_PATH}`, direct: true };
  return { redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, direct: false };
}

export class PastedUrlError extends Error {}

/**
 * The address the browser ended on after Google sign-in (the page that didn't load), pasted into the
 * dashboard. Must be http://127.0.0.1|localhost/connectors/google/callback with a live `state`; the
 * state is consumed (single use) once the address itself checks out.
 */
export function parsePastedCallback(raw: string, signIns: GoogleSignIns, nowMs: number): { pending: PendingSignIn; code: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new PastedUrlError("That isn't a web address. Copy the whole address from the browser's address bar.");
  }
  if (url.protocol !== "http:" || !isLoopbackHost(url.hostname)) {
    throw new PastedUrlError("That address isn't the one Google sends you back to (it starts with http://127.0.0.1). Copy it from the tab that didn't load.");
  }
  if (url.pathname !== CALLBACK_PATH) throw new PastedUrlError("That address doesn't look like the Google sign-in return page.");
  const state = url.searchParams.get("state") ?? "";
  const pending = state ? signIns.take(state, nowMs) : null;
  if (!pending) throw new PastedUrlError("That sign-in has expired or was already used. Start again with Sign in with Google.");
  if (pending.kind !== "shared" || `${url.protocol}//${url.host}${url.pathname}` !== pending.redirectUri) {
    throw new PastedUrlError("That address doesn't match the sign-in Steward started. Start again with Sign in with Google.");
  }
  const error = url.searchParams.get("error");
  if (error) throw new PastedUrlError(error === "access_denied" ? "Google sign-in was cancelled." : `Google sign-in failed (${error.slice(0, 80)}).`);
  const code = url.searchParams.get("code");
  if (!code) throw new PastedUrlError("That address has no sign-in code. Copy the whole address, including everything after the ?.");
  return { pending, code };
}
