/**
 * "Continue with ChatGPT": OpenAI's Sign in with ChatGPT for open-source apps, with ChatGPT plan
 * usage (https://developers.openai.com/siwc/token-sharing-open-source/sign-in). The OAuth pieces,
 * kept free of storage so they can be tested with fixtures:
 *
 *   - No shared client: each install registers its own. A stable `ext_agent_host_id`
 *     (`urn:uuid:<v4>`) is created once; the first authorize uses `client_id=dynamic_agent_client`
 *     with `agent_name_hint=Steward`; the callback returns the issued client id (`oaiapp_…`), saved and
 *     reused for every later authorize, token exchange, refresh and revoke.
 *   - Authorization code + PKCE S256, fresh `state` and `nonce` per attempt, redirect exactly
 *     `http://127.0.0.1:1455/auth/callback`. Steward usually runs on a server, so the owner pastes the
 *     address the browser ends on (the page that doesn't load) into the dashboard (`parseChatGptCallback`,
 *     the Google paste pattern); each `state` is in memory, single use, 15 minutes.
 *   - The ID token is checked against OpenAI's JWKS (issuer, audience = issued client id, expiry,
 *     nonce); plan usage needs `chatgpt.tokens.use.direct` in the granted scopes.
 *   - Refresh rotates the refresh token; the unusable-token codes are terminal (sign in again), any
 *     other failure is temporary and never erases credentials. Sign-out revokes the refresh token at
 *     the discovery document's `revocation_endpoint`.
 * Only OpenAI's fixed auth URLs are contacted. Tokens never go into URLs or logs (`redactTokens`).
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type JWTVerifyGetKey, createRemoteJWKSet, customFetch, jwtVerify } from "jose";

export const CHATGPT_ISSUER = "https://auth.openai.com";
export const CHATGPT_AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
export const CHATGPT_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
export const CHATGPT_DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
export const CHATGPT_JWKS_URL = "https://auth.openai.com/.well-known/jwks.json";
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
export const CHATGPT_CALLBACK_PORT = 1455;
export const CHATGPT_CALLBACK_PATH = "/auth/callback";
export const CHATGPT_REDIRECT_URI = `http://127.0.0.1:${CHATGPT_CALLBACK_PORT}${CHATGPT_CALLBACK_PATH}`;
export const CHATGPT_SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const CHATGPT_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const AGENT_NAME = "Steward";
export const CHATGPT_SIGN_IN_TTL_MS = 15 * 60_000;

/** Refresh errors that mean the refresh token can't be used again (errors-and-recovery → Refresh errors). */
export const TERMINAL_REFRESH_CODES = new Set(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"]);

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A new host id for this install (kept for its lifetime; not a credential, not user-identifying). */
export const newHostId = (): string => `urn:uuid:${randomUUID()}`;

const HOST_ID = /^(?:urn:uuid:[0-9a-f-]{36}|urn:ietf:params:oauth:jwk-thumbprint:[\w:.-]+|did:key:[\w]+)$/i;
export const isHostId = (v: unknown): v is string => typeof v === "string" && HOST_ID.test(v);
/** An issued client id (never the dynamic-registration entrypoint). */
export const isIssuedClientId = (v: unknown): v is string => typeof v === "string" && v !== DYNAMIC_CLIENT_ID && /^[\w.:-]{3,200}$/.test(v);

export class ChatGptSignInError extends Error {}

// ---------- pending sign-ins ----------

export interface PendingChatGptSignIn {
  state: string;
  nonce: string;
  verifier: string;
  /** The client id in the authorize request: the issued one, or `dynamic_agent_client` for a new registration. */
  clientId: string;
  redirectUri: string;
  /** The account this sign-in must come back as (a returning registration), if known. */
  expectSubject?: string;
  expiresAt: number;
}

/** Sign-ins in progress, in memory (single user, one process; a restart means "start again"). */
export class ChatGptSignIns {
  private pending = new Map<string, PendingChatGptSignIn>();

  start(p: Omit<PendingChatGptSignIn, "state" | "nonce" | "verifier" | "expiresAt">, nowMs: number): PendingChatGptSignIn & { challenge: string } {
    for (const [k, v] of this.pending) if (v.expiresAt < nowMs) this.pending.delete(k);
    while (this.pending.size >= 20) this.pending.delete(this.pending.keys().next().value as string);
    const verifier = randomBytes(32).toString("base64url");
    const entry: PendingChatGptSignIn = { ...p, state: randomBytes(24).toString("base64url"), nonce: randomBytes(24).toString("base64url"), verifier, expiresAt: nowMs + CHATGPT_SIGN_IN_TTL_MS };
    this.pending.set(entry.state, entry);
    return { ...entry, challenge: createHash("sha256").update(verifier).digest("base64url") };
  }

  has(state: string, nowMs: number): boolean {
    const p = this.pending.get(state);
    return Boolean(p && p.expiresAt >= nowMs);
  }

  /** The sign-in for this state, once. Expired or unknown = null. */
  take(state: string, nowMs: number): PendingChatGptSignIn | null {
    const p = this.pending.get(state);
    if (!p) return null;
    this.pending.delete(state);
    return p.expiresAt >= nowMs ? p : null;
  }
}

// ---------- authorize ----------

export interface AuthorizeInput {
  clientId: string;
  hostId: string;
  state: string;
  nonce: string;
  challenge: string;
  redirectUri?: string;
  /** Returning sign-in: the retained ID token of this registration (omit after sign-out). */
  idTokenHint?: string;
  /** Returning sign-in: the saved email. */
  loginHint?: string;
  /** Ask for consent again (enabling plan usage after a decline). */
  consent?: boolean;
}

/** The authorize URL (every value URL-encoded by URLSearchParams). */
export function chatgptAuthorizeUrl(a: AuthorizeInput): string {
  const first = a.clientId === DYNAMIC_CLIENT_ID;
  const q = new URLSearchParams({
    response_type: "code",
    client_id: a.clientId,
    redirect_uri: a.redirectUri ?? CHATGPT_REDIRECT_URI,
    scope: CHATGPT_SCOPE,
    resource: CHATGPT_RESOURCE,
    state: a.state,
    nonce: a.nonce,
    code_challenge: a.challenge,
    code_challenge_method: "S256",
    ext_agent_host_id: a.hostId,
  });
  if (first) q.set("agent_name_hint", AGENT_NAME);
  else {
    if (a.idTokenHint) q.set("id_token_hint", a.idTokenHint);
    if (a.loginHint) q.set("login_hint", a.loginHint);
  }
  if (a.consent) q.set("prompt", "consent");
  return `${CHATGPT_AUTHORIZE_URL}?${q}`;
}

// ---------- the pasted callback ----------

/**
 * The address the browser ended on after signing in (http://127.0.0.1:1455/auth/callback?code=…),
 * pasted into the dashboard. Host 127.0.0.1 or localhost, port 1455, exact path, a live single-use
 * state, no `error`, a code; the issued `client_id` of a new registration. The state is consumed
 * once the address itself checks out.
 */
export function parseChatGptCallback(raw: string, signIns: ChatGptSignIns, nowMs: number): { pending: PendingChatGptSignIn; code: string; clientId: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ChatGptSignInError("That isn't a web address. Copy the whole address from the browser's address bar.");
  }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname.toLowerCase()) || url.port !== String(CHATGPT_CALLBACK_PORT)) {
    throw new ChatGptSignInError(`That address isn't the one ChatGPT sends you back to (it starts with http://127.0.0.1:${CHATGPT_CALLBACK_PORT}/auth/callback). Copy it from the tab that didn't load.`);
  }
  if (url.pathname !== CHATGPT_CALLBACK_PATH) throw new ChatGptSignInError("That address doesn't look like the ChatGPT sign-in return page.");
  const state = url.searchParams.get("state") ?? "";
  const pending = state ? signIns.take(state, nowMs) : null;
  if (!pending) throw new ChatGptSignInError("That sign-in has expired or was already used. Start again with Continue with ChatGPT.");
  const error = url.searchParams.get("error");
  if (error) {
    throw new ChatGptSignInError(
      error === "access_denied"
        ? "ChatGPT sign-in was cancelled, or plan usage wasn't allowed. Start again with Continue with ChatGPT when you're ready."
        : `ChatGPT sign-in failed (${error.slice(0, 80)}).`,
    );
  }
  const code = url.searchParams.get("code");
  if (!code) throw new ChatGptSignInError("That address has no sign-in code. Copy the whole address, including everything after the ?.");
  const returned = url.searchParams.get("client_id") ?? undefined;
  let clientId: string;
  if (pending.clientId === DYNAMIC_CLIENT_ID) {
    if (!isIssuedClientId(returned)) throw new ChatGptSignInError("ChatGPT didn't finish registering Steward (the address has no client id). Start again with Continue with ChatGPT.");
    clientId = returned;
  } else {
    if (returned && returned !== pending.clientId) throw new ChatGptSignInError("That sign-in came back for a different registration. Start again with Continue with ChatGPT.");
    clientId = pending.clientId;
  }
  return { pending, code, clientId };
}

// ---------- token endpoint ----------

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  earliest_refresh_at?: number | string;
}

/** An OAuth error from the token endpoint; `terminal` = the refresh token is unusable. */
export class TokenEndpointError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly code: string | undefined,
    message: string,
    readonly terminal: boolean,
  ) {
    super(message);
  }
}

async function postForm(fetchFn: FetchLike, url: string, form: Record<string, string>, timeoutMs = 20_000): Promise<Response> {
  return fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function tokenCall(fetchFn: FetchLike, form: Record<string, string>, refresh: boolean): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await postForm(fetchFn, CHATGPT_TOKEN_URL, form);
  } catch (err) {
    throw new TokenEndpointError(undefined, undefined, `couldn't reach auth.openai.com (${err instanceof Error ? err.name : "network error"})`, false);
  }
  const text = await res.text();
  let j: Record<string, unknown> = {};
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  if (!res.ok) {
    const code = typeof j.error === "string" ? j.error : typeof (j.error as { code?: unknown })?.code === "string" ? ((j.error as { code: string }).code as string) : typeof j.code === "string" ? j.code : undefined;
    const desc = typeof j.error_description === "string" ? j.error_description : typeof (j.error as { message?: unknown })?.message === "string" ? (j.error as { message: string }).message : undefined;
    const terminal = refresh && Boolean(code && TERMINAL_REFRESH_CODES.has(code));
    throw new TokenEndpointError(res.status, code, `${res.status}${code ? ` ${code}` : ""}${desc ? `: ${desc.slice(0, 200)}` : ""}`, terminal);
  }
  if (typeof j.access_token !== "string" || !j.access_token) throw new TokenEndpointError(res.status, undefined, "the token response had no access token", false);
  return j as unknown as TokenResponse;
}

/** Exchange the code (issued client id, PKCE verifier, the same redirect and resource; no secret). */
export function exchangeChatGptCode(fetchFn: FetchLike, p: { clientId: string; code: string; verifier: string; redirectUri?: string }): Promise<TokenResponse> {
  if (!isIssuedClientId(p.clientId)) throw new ChatGptSignInError("The token exchange needs the issued client id.");
  return tokenCall(fetchFn, { grant_type: "authorization_code", client_id: p.clientId, code: p.code, code_verifier: p.verifier, redirect_uri: p.redirectUri ?? CHATGPT_REDIRECT_URI, resource: CHATGPT_RESOURCE }, false);
}

/** Refresh (rotates the refresh token; `scope` omitted to keep the grant). */
export function refreshChatGptTokens(fetchFn: FetchLike, p: { clientId: string; refreshToken: string }): Promise<TokenResponse> {
  if (!isIssuedClientId(p.clientId)) throw new TokenEndpointError(undefined, "invalid_client", "no issued client id", false);
  return tokenCall(fetchFn, { grant_type: "refresh_token", client_id: p.clientId, refresh_token: p.refreshToken, resource: CHATGPT_RESOURCE }, true);
}

// ---------- discovery, ID token ----------

export interface ChatGptDiscovery {
  issuer: string;
  jwks_uri: string;
  revocation_endpoint?: string;
}

const onAuthHost = (u: unknown): u is string => {
  try {
    const url = new URL(String(u));
    return url.protocol === "https:" && url.hostname === "auth.openai.com";
  } catch {
    return false;
  }
};

/** The openid-configuration (issuer, jwks_uri, revocation_endpoint); endpoints must stay on auth.openai.com. */
export async function fetchChatGptDiscovery(fetchFn: FetchLike): Promise<ChatGptDiscovery> {
  const res = await fetchFn(CHATGPT_DISCOVERY_URL, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`openid-configuration: HTTP ${res.status}`);
  const j = (await res.json()) as Record<string, unknown>;
  // The ID token's `iss` must equal the discovered issuer, which must be OpenAI's.
  if (j.issuer !== CHATGPT_ISSUER) throw new Error("openid-configuration: unexpected issuer");
  return {
    issuer: CHATGPT_ISSUER,
    jwks_uri: onAuthHost(j.jwks_uri) ? (j.jwks_uri as string) : CHATGPT_JWKS_URL,
    ...(onAuthHost(j.revocation_endpoint) && { revocation_endpoint: j.revocation_endpoint as string }),
  };
}

/** OpenAI's signing keys (cached by jose; an unfamiliar `kid` refetches). */
export function remoteChatGptJwks(jwksUri: string, fetchFn?: FetchLike): JWTVerifyGetKey {
  const url = onAuthHost(jwksUri) ? jwksUri : CHATGPT_JWKS_URL;
  return createRemoteJWKSet(new URL(url), { timeoutDuration: 10_000, ...(fetchFn && { [customFetch]: (u: string, init: RequestInit) => fetchFn(u, init) }) });
}

export interface VerifiedIdentity {
  subject: string;
  email?: string;
}

/** Signature against the JWKS, issuer, audience = issued client id, expiry (5 s skew), nonce. */
export async function verifyChatGptIdToken(idToken: string, p: { clientId: string; nonce: string; jwks: JWTVerifyGetKey; now?: Date }): Promise<VerifiedIdentity> {
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(idToken, p.jwks, { issuer: CHATGPT_ISSUER, audience: p.clientId, requiredClaims: ["sub", "exp", "iat"], clockTolerance: 5, ...(p.now && { currentDate: p.now }) }));
  } catch (err) {
    throw new ChatGptSignInError(`ChatGPT's sign-in token didn't check out (${err instanceof Error ? (err as { code?: string }).code ?? err.name : "invalid"}). Start again.`);
  }
  if (payload.nonce !== p.nonce) throw new ChatGptSignInError("ChatGPT's sign-in token is for a different sign-in attempt. Start again.");
  if (typeof payload.sub !== "string" || !payload.sub) throw new ChatGptSignInError("ChatGPT's sign-in token has no account id. Start again.");
  const email = typeof payload.email === "string" && payload.email && payload.email_verified !== false ? payload.email : undefined;
  return { subject: payload.sub, ...(email && { email }) };
}

export const grantedScopes = (scope: string | undefined): string[] => [...new Set((scope ?? "").split(/\s+/).filter(Boolean))].sort();
export const hasPlanScope = (scopes: string[]): boolean => scopes.includes(CHATGPT_PLAN_SCOPE);

// ---------- revoke ----------

/**
 * Revoke the refresh token (form: token, token_type_hint=refresh_token, client_id). An empty 200 is
 * success, also for an already-invalid token. Network errors and 5xx retry with backoff; false =
 * not confirmed (the caller still clears the tokens and says so).
 */
export async function revokeChatGptToken(fetchFn: FetchLike, p: { endpoint: string; clientId: string; refreshToken: string; retries?: number; backoffMs?: number }): Promise<boolean> {
  if (!onAuthHost(p.endpoint)) return false;
  const tries = (p.retries ?? 2) + 1;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await postForm(fetchFn, p.endpoint, { token: p.refreshToken, token_type_hint: "refresh_token", client_id: p.clientId }, 10_000);
      if (res.ok) return true;
      if (res.status < 500) return false;
    } catch {
      // network: retry
    }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, (p.backoffMs ?? 500) * 2 ** i));
  }
  return false;
}

// ---------- tokens at rest ----------

/** What a ChatGPT connection keeps in its encrypted fields (all strings). */
export interface ChatGptCredential {
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  /** ms since epoch */
  expiresAt?: string;
  earliestRefreshAt?: string;
  scopes: string;
  clientId: string;
  subject: string;
  email?: string;
  savedAt: string;
}

/** `earliest_refresh_at` as ms (Unix seconds, ms or an ISO time). */
export function earliestRefreshMs(v: number | string | undefined): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "number" || /^\d+(?:\.\d+)?$/.test(String(v))) {
    const n = Number(v);
    return n < 1e12 ? n * 1000 : n;
  }
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : undefined;
}

/** The fields to save after a code exchange or refresh (the refresh token rotates together with the rest). */
export function credentialFields(t: TokenResponse, base: { clientId: string; subject: string; email?: string; previous?: Record<string, string> }, nowMs: number): Record<string, string> {
  const scopes = grantedScopes(t.scope ?? base.previous?.scopes?.replace(/,/g, " "));
  const earliest = earliestRefreshMs(t.earliest_refresh_at);
  const out: Record<string, string> = {
    accessToken: t.access_token,
    expiresAt: String(nowMs + Math.max(60, Number(t.expires_in) || 3600) * 1000),
    scopes: scopes.join(" "),
    clientId: base.clientId,
    subject: base.subject,
    savedAt: new Date(nowMs).toISOString(),
  };
  const refresh = t.refresh_token ?? base.previous?.refreshToken;
  if (refresh) out.refreshToken = refresh;
  const id = t.id_token ?? base.previous?.idToken;
  if (id) out.idToken = id;
  if (earliest) out.earliestRefreshAt = String(earliest);
  if (base.email) out.email = base.email;
  return out;
}

/** The token values to scrub from any error or log line. */
export const tokenSecrets = (f: Record<string, string> | undefined): string[] => (f ? [f.accessToken, f.refreshToken, f.idToken].filter((s): s is string => Boolean(s)) : []);

/** Scrub tokens (plain, JSON- and URL-encoded) and anything JWT-shaped. */
export function redactTokens(text: string, secrets: ReadonlyArray<string | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (!s || s.length < 6) continue;
    for (const f of [...new Set([s, JSON.stringify(s).slice(1, -1), encodeURIComponent(s)])].sort((a, b) => b.length - a.length)) out = out.split(f).join("[redacted]");
  }
  return out.replace(/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/g, "[redacted]");
}
