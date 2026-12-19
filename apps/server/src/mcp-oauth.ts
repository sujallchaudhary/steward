/**
 * OAuth sign-in for connected apps (MCP servers whose auth is "oauth"). The MCP SDK does the protocol:
 * discovery of the authorization server (protected-resource + authorization-server metadata), dynamic
 * client registration when the server supports it, the authorization-code flow with PKCE, the token
 * exchange, and refreshing tokens when a request gets a 401. This file is the SDK's
 * `OAuthClientProvider` for one connection: it keeps that connection's state encrypted in
 * `mcp_connections.oauth_enc` (with APP_SECRET), never returned by the API.
 *
 * Flow: dashboard "Sign in" → `startSignIn` → the app's sign-in page → the browser comes back to
 * `/connectors/mcp/callback?code&state` → `finishSignIn` (state checked, single use, 15 min) → tokens
 * saved → tools discovered. Later requests attach and refresh tokens through the transport.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { type DB, type McpConnection, setAppOAuthState } from "@steward/core";
import { decryptJson, encryptJson } from "./crypto.ts";

/** How long a started sign-in may take before its `state` is refused. */
export const SIGN_IN_TTL_MS = 15 * 60_000;
export const OAUTH_CALLBACK_PATH = "/connectors/mcp/callback";

export interface OAuthState {
  /** Client registration: from dynamic registration, or the client id/secret the user entered. */
  client?: OAuthClientInformationMixed;
  /** The user entered the client (no dynamic registration): never discard it on invalidation. */
  staticClient?: boolean;
  tokens?: OAuthTokens;
  tokensSavedAt?: string;
  /** PKCE verifier of the sign-in in progress. */
  verifier?: string;
  /** `state` of the sign-in in progress (`<connectionId>.<random>`), and when it was issued. */
  pending?: string;
  pendingAt?: string;
  /**
   * The redirect URI of the latest sign-in (Steward's address as the owner's browser saw it). The
   * token exchange must repeat it exactly, and a dynamically registered client is tied to it.
   */
  redirect?: string;
}

export const readOAuthState = (secret: string, c: Pick<McpConnection, "oauthEnc">): OAuthState =>
  c.oauthEnc ? decryptJson<OAuthState>(secret, c.oauthEnc) : {};
export const encryptOAuthState = (secret: string, s: OAuthState): string => encryptJson(secret, s);

/** The connection id a callback `state` belongs to (the part before the dot). */
export const connectionIdOfState = (state: string): string | null => {
  const id = state.split(".")[0] ?? "";
  return /^[0-9a-f-]{36}$/i.test(id) ? id : null;
};

const sameString = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Is `state` the live, unexpired sign-in for this connection? */
export function stateMatches(s: OAuthState, state: string, nowMs: number): boolean {
  if (!s.pending || !s.pendingAt) return false;
  if (nowMs - new Date(s.pendingAt).getTime() > SIGN_IN_TTL_MS) return false;
  return sameString(s.pending, state);
}

/**
 * The SDK provider for one connection. Every change is written straight back (encrypted), so a
 * sign-in started in one request can be finished in the callback request.
 */
export class ConnectionOAuthProvider implements OAuthClientProvider {
  /** Where the SDK wanted to send the user (set by redirectToAuthorization). */
  authorizationUrl?: URL;
  private s: OAuthState;

  constructor(
    private readonly db: DB,
    private readonly secret: string,
    private readonly conn: McpConnection,
    private readonly redirect: string,
    private readonly now: () => Date,
  ) {
    this.s = readOAuthState(secret, conn);
  }

  private async persist(): Promise<void> {
    const client = this.s.client?.client_id ?? null;
    await setAppOAuthState(this.db, this.conn.id, {
      oauthEnc: encryptOAuthState(this.secret, this.s),
      oauthClientId: client,
      oauthSignedInAt: this.s.tokens && this.s.tokensSavedAt ? new Date(this.s.tokensSavedAt) : null,
    });
  }

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    const secretClient = Boolean(this.s.client && "client_secret" in this.s.client && this.s.client.client_secret);
    return {
      client_name: "Steward",
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: secretClient ? "client_secret_post" : "none",
      ...(this.conn.oauthScope && { scope: this.conn.oauthScope }),
    };
  }

  async state(): Promise<string> {
    this.s.pending = `${this.conn.id}.${randomBytes(24).toString("base64url")}`;
    this.s.pendingAt = this.now().toISOString();
    this.s.redirect = this.redirect;
    await this.persist();
    return this.s.pending;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.s.client;
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    this.s.client = info;
    this.s.redirect = this.redirect;
    await this.persist();
  }

  /**
   * Before a new sign-in: a client Steward registered automatically for another address (e.g. it was
   * set up at localhost and is now opened through a domain) can't use this redirect, so it's
   * forgotten (with its tokens) and registered again. A client the user entered is kept: they
   * allow the redirect in the app themselves.
   */
  async forgetClientForOtherRedirect(): Promise<boolean> {
    const c = this.s.client;
    if (!c || this.s.staticClient) return false;
    const registered = "redirect_uris" in c && Array.isArray(c.redirect_uris) ? c.redirect_uris.map(String) : null;
    const other = registered ? !registered.includes(this.redirect) : Boolean(this.s.redirect && this.s.redirect !== this.redirect);
    if (!other) return false;
    delete this.s.client;
    delete this.s.tokens;
    delete this.s.tokensSavedAt;
    await this.persist();
    return true;
  }

  tokens(): OAuthTokens | undefined {
    return this.s.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.s.tokens = tokens;
    this.s.tokensSavedAt = this.now().toISOString();
    await this.persist();
  }

  redirectToAuthorization(url: URL): void {
    // Server side there is no browser to redirect: hand the URL to the dashboard (startSignIn), or
    // note that a background request found the sign-in expired.
    this.authorizationUrl = url;
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    this.s.verifier = verifier;
    await this.persist();
  }

  codeVerifier(): string {
    if (!this.s.verifier) throw new Error("No sign-in is in progress for this app. Start it again from Connectors.");
    return this.s.verifier;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all" || scope === "tokens") {
      delete this.s.tokens;
      delete this.s.tokensSavedAt;
    }
    if ((scope === "all" || scope === "client") && !this.s.staticClient) delete this.s.client;
    if (scope === "all" || scope === "verifier") delete this.s.verifier;
    await this.persist();
  }

  /** The sign-in finished (or was abandoned): the state and verifier are single-use. */
  async clearPending(): Promise<void> {
    delete this.s.pending;
    delete this.s.pendingAt;
    delete this.s.verifier;
    await this.persist();
  }

  async signOut(): Promise<void> {
    delete this.s.tokens;
    delete this.s.tokensSavedAt;
    delete this.s.pending;
    delete this.s.pendingAt;
    delete this.s.verifier;
    await this.persist();
  }
}

/** Initial state for a connection whose client the user registered by hand (no dynamic registration). */
export function staticClientState(clientId: string, clientSecret?: string | null): OAuthState {
  return {
    client: { client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) },
    staticClient: true,
  };
}
