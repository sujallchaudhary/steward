/**
 * ChatGPT plan connections at runtime: the registration (host id, issued client id), sign-in
 * (start → paste the callback address → finish), the access token kept fresh (single-flight
 * refresh, rotation saved), the usage-limit pause, and sign-out. OAuth primitives are in
 * integrations/chatgpt-signin.ts, the request adapter in @steward/brain chatgpt.ts. ModelsManager
 * (model-connections.ts) owns the connection rows; this class reads and writes them through `host`.
 *
 * Usage limit (429 subscription_sharing_usage_limit_exceeded): the connection's status becomes
 * `usage_limit` (shown as "Usage limit reached · Manage usage"). While it lasts, requests that don't
 * come from the owner (background jobs, heartbeat, scheduled tasks) are refused locally without
 * calling OpenAI, and the task engine doesn't start runs (`pausedReason`). A request the owner makes
 * (a chat message on any channel, the connection check: `asOwner`) still goes out, as the owner's
 * retry; inside that same request further calls are refused once the limit came back, so the SDK's
 * own retries don't hammer OpenAI. The first successful request clears the pause. There is never a
 * fallback to another provider or billing path.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import {
  CHATGPT_MODELS_URL,
  type CatalogModel,
  ChatGptError,
  type ChatGptOutcome,
  chatgptErrorFrom,
  chatgptErrorText,
  chatgptModelsFrom,
  createChatGptFetch,
} from "@steward/brain";
import type { ModelConnectionStatus } from "@steward/core";
import type { JWTVerifyGetKey } from "jose";
import {
  CHATGPT_CALLBACK_PATH,
  CHATGPT_CALLBACK_PORT,
  CHATGPT_SIGN_IN_TTL_MS,
  type ChatGptDiscovery,
  ChatGptSignInError,
  ChatGptSignIns,
  DYNAMIC_CLIENT_ID,
  type FetchLike,
  TokenEndpointError,
  chatgptAuthorizeUrl,
  credentialFields,
  exchangeChatGptCode,
  fetchChatGptDiscovery,
  grantedScopes,
  hasPlanScope,
  isHostId,
  isIssuedClientId,
  newHostId,
  parseChatGptCallback,
  redactTokens,
  refreshChatGptTokens,
  remoteChatGptJwks,
  revokeChatGptToken,
  tokenSecrets,
  verifyChatGptIdToken,
} from "./integrations/chatgpt-signin.ts";
import type { IntegrationStore } from "./integrations/store.ts";

/** Saved in the `chatgpt` integration row; survives sign-out and removal (a later sign-in reuses it). */
export interface ChatGptRegistration {
  hostId: string;
  clientId?: string;
  subject?: string;
  email?: string;
  /** The one-time "You're using your ChatGPT plan" welcome was dismissed. */
  welcomeSeen?: boolean;
}

/** How ChatGptPlan reaches the connection rows (ModelsManager). */
export interface PlanConnectionHost {
  fields(id: string): Record<string, string> | undefined;
  status(id: string): ModelConnectionStatus | undefined;
  save(id: string, patch: { fields?: Record<string, string>; status?: ModelConnectionStatus; error?: string | null }): Promise<void>;
}

export interface ChatGptPlanDeps {
  store: IntegrationStore;
  host: PlanConnectionHost;
  fetch?: FetchLike;
  now?: () => Date;
  log?: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
  /** Tests: a local key set and discovery document instead of OpenAI's. */
  jwks?: JWTVerifyGetKey;
  discovery?: ChatGptDiscovery;
  /** Refresh this long before expiry (5 min). */
  refreshSkewMs?: number;
  /** Listen on 127.0.0.1:1455 during a same-machine sign-in (off in tests). */
  loopback?: boolean;
  /** Revocation retries' backoff (tests: 0). */
  revokeBackoffMs?: number;
}

/** What `finish` produced: the fields to save on the connection, and whether plan usage was granted. */
export interface FinishedSignIn {
  fields: Record<string, string>;
  planUsage: boolean;
  email?: string;
}

const owner = new AsyncLocalStorage<{ limitHit?: ChatGptError }>();
/** Run an owner-initiated request (a chat turn, the connection check): it may retry a paused plan. */
export const asOwner = <T>(fn: () => Promise<T>): Promise<T> => owner.run({}, fn);

const TOKEN_KEYS = ["accessToken", "refreshToken", "idToken", "expiresAt", "earliestRefreshAt"] as const;

export class ChatGptPlan {
  private signIns = new ChatGptSignIns();
  private refreshing = new Map<string, Promise<string>>();
  private learned = new Map<string, Set<string>>();
  private discoveryDoc?: Promise<ChatGptDiscovery>;
  private jwksKeys?: JWTVerifyGetKey;
  private fetchFn: FetchLike;
  private now: () => Date;
  private listener?: { close(): void };

  constructor(private deps: ChatGptPlanDeps) {
    this.fetchFn = deps.fetch ?? ((u, i) => fetch(u, i));
    this.now = deps.now ?? (() => new Date());
  }

  // ---------- registration ----------

  /** The saved registration; the host id is created and saved once, before the first sign-in. */
  async registration(): Promise<ChatGptRegistration> {
    const row = (await this.deps.store.get<ChatGptRegistration>("chatgpt"))?.credentials;
    if (row && isHostId(row.hostId)) return row;
    const fresh: ChatGptRegistration = { hostId: newHostId() };
    await this.deps.store.save("chatgpt", { credentials: fresh, status: "connected" });
    return fresh;
  }

  private async saveRegistration(patch: Partial<ChatGptRegistration>): Promise<void> {
    const current = await this.registration();
    await this.deps.store.save("chatgpt", { credentials: { ...current, ...patch } });
  }

  async welcomeSeen(): Promise<boolean> {
    return Boolean((await this.registration()).welcomeSeen);
  }

  async markWelcomeSeen(): Promise<void> {
    await this.saveRegistration({ welcomeSeen: true });
  }

  // ---------- sign-in ----------

  /**
   * A new authorize URL. Returning installs reuse the issued client id (with the retained ID token and
   * email as hints); `newAccount` registers again with `dynamic_agent_client`; `consent` asks for
   * consent again (enabling plan usage after a decline). `sameMachine` (the dashboard is on
   * localhost) also listens on 127.0.0.1:1455 for 15 minutes so the sign-in can finish by itself.
   */
  async start(opts: { newAccount?: boolean; consent?: boolean; idTokenHint?: string; sameMachine?: boolean; onCallback?: (url: string) => Promise<void> } = {}): Promise<{ url: string }> {
    const reg = await this.registration();
    const reuse = !opts.newAccount && isIssuedClientId(reg.clientId);
    const p = this.signIns.start({ clientId: reuse ? reg.clientId! : DYNAMIC_CLIENT_ID, redirectUri: `http://127.0.0.1:${CHATGPT_CALLBACK_PORT}${CHATGPT_CALLBACK_PATH}`, ...(reuse && reg.subject && { expectSubject: reg.subject }) }, this.now().getTime());
    const url = chatgptAuthorizeUrl({
      clientId: p.clientId,
      hostId: reg.hostId,
      state: p.state,
      nonce: p.nonce,
      challenge: p.challenge,
      ...(reuse && opts.idTokenHint && { idTokenHint: opts.idTokenHint }),
      ...(reuse && reg.email && { loginHint: reg.email }),
      ...(opts.consent && { consent: true }),
    });
    if (opts.sameMachine && opts.onCallback && this.deps.loopback) this.listen(opts.onCallback);
    return { url };
  }

  /** Is this state still waiting (the loopback listener's check before it consumes anything)? */
  pending(state: string): boolean {
    return this.signIns.has(state, this.now().getTime());
  }

  /** Check the pasted address, exchange the code, validate the ID token and scopes. Nothing is saved on failure. */
  async finish(raw: string): Promise<FinishedSignIn> {
    const { pending, code, clientId } = parseChatGptCallback(raw, this.signIns, this.now().getTime());
    let tokens;
    try {
      tokens = await exchangeChatGptCode(this.fetchFn, { clientId, code, verifier: pending.verifier, redirectUri: pending.redirectUri });
    } catch (err) {
      if (err instanceof TokenEndpointError) {
        this.deps.log?.warn({ status: err.status, code: err.code }, "chatgpt: code exchange failed");
        // A new registration's issued id is kept, so the next attempt reuses it.
        if (pending.clientId === DYNAMIC_CLIENT_ID && err.code === "invalid_grant") await this.saveRegistration({ clientId });
        throw new ChatGptSignInError(`ChatGPT didn't accept the sign-in (${err.code ?? err.status ?? "error"}). Start again with Continue with ChatGPT.`);
      }
      throw err;
    }
    if (!tokens.id_token) throw new ChatGptSignInError("ChatGPT's answer had no sign-in token. Start again.");
    const identity = await verifyChatGptIdToken(tokens.id_token, { clientId, nonce: pending.nonce, jwks: await this.jwks(), now: this.now() });
    if (pending.expectSubject && identity.subject !== pending.expectSubject) {
      throw new ChatGptSignInError("You signed in with a different ChatGPT account than the one Steward is registered with. Sign in with that account, or choose Use a different ChatGPT account.");
    }
    if (!tokens.refresh_token) throw new ChatGptSignInError("ChatGPT didn't grant offline access, so Steward couldn't stay signed in. Start again and allow it.");
    const scopes = grantedScopes(tokens.scope);
    const planUsage = hasPlanScope(scopes);
    await this.saveRegistration({ clientId, subject: identity.subject, ...(identity.email && { email: identity.email }) });
    const fields = { ...credentialFields(tokens, { clientId, subject: identity.subject, email: identity.email }, this.now().getTime()), planUsage: planUsage ? "on" : "off" };
    this.deps.log?.info({ planUsage, newRegistration: pending.clientId === DYNAMIC_CLIENT_ID }, "chatgpt: signed in");
    this.stopListening();
    return { fields, planUsage, ...(identity.email && { email: identity.email }) };
  }

  private async discovery(): Promise<ChatGptDiscovery> {
    if (this.deps.discovery) return this.deps.discovery;
    this.discoveryDoc ??= fetchChatGptDiscovery(this.fetchFn).catch((err) => {
      this.discoveryDoc = undefined;
      throw err;
    });
    return this.discoveryDoc;
  }

  private async jwks(): Promise<JWTVerifyGetKey> {
    if (this.deps.jwks) return this.deps.jwks;
    this.jwksKeys ??= remoteChatGptJwks((await this.discovery()).jwks_uri);
    return this.jwksKeys;
  }

  /**
   * Optional: while a sign-in started from a dashboard on this machine is pending, answer
   * http://127.0.0.1:1455/auth/callback so it completes without pasting. Bound to 127.0.0.1 only,
   * only when the port is free, closed after a success or 15 minutes.
   */
  private listen(onCallback: (url: string) => Promise<void>): void {
    if (this.listener) return;
    const server = createServer((req, res) => {
      const full = `http://127.0.0.1:${CHATGPT_CALLBACK_PORT}${req.url ?? "/"}`;
      const u = new URL(full);
      if (req.method !== "GET" || u.pathname !== CHATGPT_CALLBACK_PATH || !this.pending(u.searchParams.get("state") ?? "")) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      void onCallback(full).then(
        () => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page("You're signed in with ChatGPT. You can close this tab and go back to Steward.")),
        (err: unknown) => res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(page(err instanceof ChatGptSignInError ? err.message : "The sign-in didn't finish. Go back to Steward and try again.")),
      );
    });
    const timer = setTimeout(() => this.stopListening(), CHATGPT_SIGN_IN_TTL_MS);
    timer.unref?.();
    server.on("error", () => {
      clearTimeout(timer);
      this.listener = undefined; // port taken (or not allowed): the paste flow still works
    });
    server.listen(CHATGPT_CALLBACK_PORT, "127.0.0.1");
    server.unref();
    this.listener = {
      close: () => {
        clearTimeout(timer);
        server.close();
      },
    };
  }

  stopListening(): void {
    this.listener?.close();
    this.listener = undefined;
  }

  // ---------- tokens ----------

  /** A fresh access token for this connection (refreshed near expiry, one refresh at a time). */
  async accessToken(id: string): Promise<string> {
    const f = this.deps.host.fields(id);
    if (!f?.refreshToken && !f?.accessToken) throw this.error("signed_out", 401);
    if (f.planUsage === "off") throw this.error("plan_disabled", 403);
    const now = this.now().getTime();
    const exp = Number(f.expiresAt) || 0;
    const skew = this.deps.refreshSkewMs ?? 5 * 60_000;
    if (f.accessToken && exp - now > skew) return f.accessToken;
    const earliest = Number(f.earliestRefreshAt) || 0;
    // Still valid but inside the skew: wait for earliest_refresh_at when OpenAI asked for it.
    if (f.accessToken && exp > now && earliest > now) return f.accessToken;
    if (!f.refreshToken) throw this.error("signed_out", 401);
    const running = this.refreshing.get(id);
    if (running) return running;
    const p = this.refresh(id, f).finally(() => this.refreshing.delete(id));
    this.refreshing.set(id, p);
    return p;
  }

  private async refresh(id: string, f: Record<string, string>): Promise<string> {
    const now = this.now().getTime();
    try {
      const t = await refreshChatGptTokens(this.fetchFn, { clientId: f.clientId ?? "", refreshToken: f.refreshToken! });
      const next = credentialFields(t, { clientId: f.clientId!, subject: f.subject ?? "", email: f.email, previous: f }, now);
      // A refresh that reports scopes re-decides plan usage; otherwise the grant is unchanged.
      next.planUsage = t.scope ? (hasPlanScope(grantedScopes(t.scope)) ? "on" : "off") : (f.planUsage ?? "on");
      await this.deps.host.save(id, { fields: next });
      return next.accessToken!;
    } catch (err) {
      if (!(err instanceof TokenEndpointError)) throw err;
      const secrets = tokenSecrets(f);
      this.deps.log?.warn({ status: err.status, code: err.code, terminal: err.terminal, err: redactTokens(err.message, secrets) }, "chatgpt: token refresh failed");
      if (err.terminal) {
        // The refresh token is unusable: clear the tokens, keep the registration (client id, host id).
        await this.deps.host.save(id, { fields: clearedTokens(f), status: "needs_signin", error: chatgptErrorText("signed_out") });
        throw this.error("signed_out", 401);
      }
      if (err.code === "invalid_client") {
        await this.deps.host.save(id, { status: "error", error: "ChatGPT no longer accepts Steward's registration (invalid_client). Remove this connection and choose Continue with ChatGPT again." });
        throw this.error("config", 403);
      }
      // Temporary: never erase credentials. A still-valid access token keeps working.
      if (f.accessToken && (Number(f.expiresAt) || 0) > now) return f.accessToken;
      throw this.error("unavailable", 503);
    }
  }

  private error(kind: ChatGptError["kind"], status: number): ChatGptError {
    return new ChatGptError(kind, chatgptErrorText(kind), status);
  }

  // ---------- requests ----------

  /** The fetch for this connection's AI SDK model (bearer, plan rules, outcome → limit state). */
  fetchFor(id: string): typeof fetch {
    let learned = this.learned.get(id);
    if (!learned) this.learned.set(id, (learned = new Set()));
    return createChatGptFetch({
      accessToken: () => this.accessToken(id),
      fetch: this.fetchFn,
      learned,
      admit: () => this.admit(id),
      onOutcome: (o) => this.onOutcome(id, o),
    });
  }

  /** Refuse locally: after a limit inside this owner request, or any non-owner request while paused. */
  admit(id: string): ChatGptError | null {
    const scope = owner.getStore();
    if (scope?.limitHit) return scope.limitHit;
    if (!scope && this.deps.host.status(id) === "usage_limit") return chatgptErrorFrom(429, { error: { code: "subscription_sharing_usage_limit_exceeded", message: "paused" } });
    return null;
  }

  onOutcome(id: string, o: ChatGptOutcome): void {
    const status = this.deps.host.status(id);
    const save = (patch: Parameters<PlanConnectionHost["save"]>[1]) =>
      void this.deps.host.save(id, patch).catch((err: unknown) => this.deps.log?.warn({ err: String(err) }, "chatgpt: couldn't save the connection status"));
    if (o.ok) {
      if (status === "usage_limit" || status === "error") {
        save({ status: "ok", error: null });
        this.deps.log?.info({}, "chatgpt: plan usage works again");
      }
      return;
    }
    const e = o.error;
    this.deps.log?.warn({ kind: e.kind, status: e.status, code: e.code, param: e.param, requestId: e.requestId }, "chatgpt: request failed");
    if (e.kind === "usage_limit") {
      const scope = owner.getStore();
      if (scope) scope.limitHit = e;
      if (status !== "usage_limit") save({ status: "usage_limit", error: e.message });
    } else if (e.kind === "invalid_user" || e.kind === "config" || e.kind === "not_eligible") {
      save({ status: "error", error: e.message });
    }
  }

  /** Why background work on this connection can't start now (the usage-limit pause), else null. */
  pausedReason(id: string): string | null {
    return this.deps.host.status(id) === "usage_limit" ? chatgptErrorText("usage_limit") : null;
  }

  /** The account's models (GET /v1/models with the access token; visibility "list"). */
  async listModels(id: string): Promise<CatalogModel[]> {
    const token = await this.accessToken(id);
    let res: Response;
    try {
      res = await this.fetchFn(CHATGPT_MODELS_URL, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    } catch (err) {
      throw new ChatGptError("unavailable", `Couldn't reach ChatGPT to list your models (${err instanceof Error ? err.name : "network error"}).`, 503);
    }
    const text = await res.text();
    let j: unknown = text;
    try {
      j = JSON.parse(text);
    } catch {
      // keep the text
    }
    if (!res.ok) throw chatgptErrorFrom(res.status, j, res.headers.get("x-request-id") ?? undefined);
    const models = chatgptModelsFrom(j);
    if (!models.length) throw new ChatGptError("other", "ChatGPT listed no models for this account.", 200);
    return models;
  }

  /** Sign out: revoke the refresh token at the revocation endpoint. False = not confirmed. */
  async revoke(f: Record<string, string> | undefined): Promise<boolean> {
    if (!f?.refreshToken || !isIssuedClientId(f.clientId)) return true;
    try {
      const endpoint = (await this.discovery()).revocation_endpoint;
      if (!endpoint) return false;
      return await revokeChatGptToken(this.fetchFn, { endpoint, clientId: f.clientId, refreshToken: f.refreshToken, backoffMs: this.deps.revokeBackoffMs });
    } catch (err) {
      this.deps.log?.warn({ err: redactTokens(String(err), tokenSecrets(f)) }, "chatgpt: revocation failed");
      return false;
    }
  }
}

/** The fields without any token (registration facts kept for the next sign-in). */
export function clearedTokens(f: Record<string, string>): Record<string, string> {
  const out = { ...f };
  for (const k of TOKEN_KEYS) delete out[k];
  return out;
}

const page = (text: string) =>
  `<!doctype html><meta charset="utf-8"><title>Steward</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><p>${text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}</p></body>`;
