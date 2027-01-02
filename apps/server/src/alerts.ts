/**
 * Failure hygiene: when something breaks (a background job keeps failing, Telegram or WhatsApp
 * drops, Google needs reconnecting, the daily spend cap is hit), tell the user ONCE, then stay
 * quiet for 24 hours per problem key. The message never goes through the failing channel (Telegram
 * down → WhatsApp, and the reverse), and every active problem is listed on the dashboard banner
 * (`GET /api/alerts`) whether or not a message got out.
 *
 * Cooldowns live in the nudges log (core/services/alerts.ts) so restarts don't re-alert; the list
 * of active problems is in memory and rebuilt by `check()` (status-based problems) and the job
 * failure counter (`trackFailures`).
 */
import { type DB, alertCoolingDown, getProfile, localDate, localToDate, logAlert, spendSince } from "@steward/core";
import type { Logger } from "pino";
import { type EventBus, recordingNotifier } from "./events.ts";

export type ProblemKind = "job" | "telegram" | "whatsapp" | "google" | "budget" | "chatgpt";

export interface ProblemInput {
  /** Stable per problem: "job:calendar-sync", "telegram", "google", "budget". */
  key: string;
  kind: ProblemKind;
  title: string;
  detail: string;
}

export interface Problem extends ProblemInput {
  since: string;
  /** Whether the user was told on a chat channel (within the cooldown). */
  notified: boolean;
}

/** A chat channel alerts can go out on. `send` reports whether the message was delivered. */
export interface AlertChannel {
  name: "telegram" | "whatsapp";
  send(text: string): Promise<{ delivered: boolean; id?: number }>;
}

export interface AlertDeps {
  db: DB;
  log: Pick<Logger, "warn" | "error" | "info">;
  bus?: EventBus;
  /** Channels in preference order (read at send time: settings can change). */
  channels: () => AlertChannel[];
  now?: () => Date;
  cooldownMs?: number;
}

export type RaiseResult = "sent" | "cooling" | "undelivered";

class Undelivered extends Error {}

export class Alerts {
  private problems = new Map<string, Problem & { dismissed: boolean }>();
  private inFlight = new Set<string>();

  constructor(private deps: AlertDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Mark a problem active and tell the user, unless they were told about this key in the last 24h. */
  async raise(p: ProblemInput): Promise<RaiseResult> {
    const now = this.now();
    const existing = this.problems.get(p.key);
    this.problems.set(p.key, { ...p, since: existing?.since ?? now.toISOString(), notified: existing?.notified ?? false, dismissed: existing?.dismissed ?? false });
    if (!existing || existing.detail !== p.detail) this.deps.bus?.emit("all");

    if (this.inFlight.has(p.key)) return "cooling";
    this.inFlight.add(p.key);
    try {
      if (await alertCoolingDown(this.deps.db, p.key, now, this.deps.cooldownMs)) {
        this.mark(p.key, true);
        return "cooling";
      }
      const text = `⚠️ ${p.title}\n${p.detail}`;
      // Saved to the conversation and pushed live like any proactive message, but only once delivered.
      const notifier = recordingNotifier({ send: () => this.deliver(text, p.kind) }, this.deps.db, this.deps.bus);
      try {
        const id = await notifier.send(text);
        await logAlert(this.deps.db, p.key, text, now, id);
        this.mark(p.key, true);
        return "sent";
      } catch (err) {
        if (!(err instanceof Undelivered)) throw err;
        this.deps.log.warn({ alert: p.key }, "alert not delivered on any chat channel; shown on the dashboard");
        return "undelivered";
      }
    } finally {
      this.inFlight.delete(p.key);
    }
  }

  /** The problem went away (the cooldown still applies if it comes back within 24h). */
  resolve(key: string): void {
    if (this.problems.delete(key)) this.deps.bus?.emit("all");
  }

  /** Reconcile one family of status-based problems: raise the current ones, resolve the rest. */
  async sync(kinds: ProblemKind[], current: ProblemInput[]): Promise<void> {
    const keys = new Set(current.map((p) => p.key));
    for (const [key, p] of this.problems) if (kinds.includes(p.kind) && !keys.has(key)) this.resolve(key);
    for (const p of current) await this.raise(p);
  }

  /** Hide a problem from the dashboard banner until it resolves (or its detail changes). */
  dismiss(key: string): boolean {
    const p = this.problems.get(key);
    if (!p) return false;
    p.dismissed = true;
    this.deps.bus?.emit("all");
    return true;
  }

  /** Active, undismissed problems, oldest first. */
  active(): Problem[] {
    return [...this.problems.values()]
      .filter((p) => !p.dismissed)
      .map(({ dismissed: _, ...p }) => p)
      .sort((a, b) => a.since.localeCompare(b.since));
  }

  private mark(key: string, notified: boolean) {
    const p = this.problems.get(key);
    if (p) p.notified = notified;
  }

  /** Try each channel in order, skipping the one that is the subject of the alert. */
  private async deliver(text: string, kind: ProblemKind): Promise<number | undefined> {
    for (const ch of this.deps.channels()) {
      if (ch.name === kind) continue;
      try {
        const r = await ch.send(text);
        if (r.delivered) return r.id;
      } catch (err) {
        this.deps.log.warn({ channel: ch.name, err: String(err) }, "alert send failed; trying the next channel");
      }
    }
    throw new Undelivered();
  }
}

// ---------- Status-based problems (checked every minute and after relevant events) ----------

export interface StatusSources {
  telegram?: () => { state: string; error?: string };
  whatsapp?: () => { state: string; error?: string } | undefined;
  /** Google integration status and last error, if connected at some point. */
  google?: () => Promise<{ status: string; lastError?: string | null } | null>;
  /** Daily cap (USD), read live. */
  dailyBudgetUsd?: () => number;
  /** The selected ChatGPT plan connection's status, when the selection runs on one. */
  chatgpt?: () => { status: string; error?: string | null } | null;
}

/** Which status-based problems exist right now. Pure apart from the reads it is given. */
export async function currentProblems(db: DB, src: StatusSources, now: Date): Promise<ProblemInput[]> {
  const out: ProblemInput[] = [];
  const tg = src.telegram?.();
  if (tg?.state === "error") {
    out.push({ key: "telegram", kind: "telegram", title: "Telegram bot stopped", detail: `${tg.error ?? "The bot isn't running"}. Fix it in the dashboard: Connectors → Telegram.` });
  }
  const wa = src.whatsapp?.();
  // "unlinked" with an error = WhatsApp logged Steward out (a timed-out linking attempt isn't a failure).
  if (wa && (wa.state === "error" || (wa.state === "unlinked" && wa.error && !/timed out/i.test(wa.error)))) {
    out.push({ key: "whatsapp", kind: "whatsapp", title: "WhatsApp disconnected", detail: `${wa.error ?? "WhatsApp isn't connected"} Dashboard: Connectors → WhatsApp.` });
  }
  const g = await src.google?.().catch(() => null);
  if (g?.status === "needs_reconnect") {
    out.push({
      key: "google",
      kind: "google",
      title: "Google needs reconnecting",
      detail: `Calendar sync stopped${g.lastError ? ` (${g.lastError.slice(0, 160)})` : ""}. Reconnect in Connectors → Google Calendar.`,
    });
  }
  const plan = src.chatgpt?.();
  if (plan?.status === "usage_limit") {
    out.push({
      key: "chatgpt",
      kind: "chatgpt",
      title: "ChatGPT usage limit reached",
      detail: "Your ChatGPT plan (or the limit you set for Steward) is used up for now, so Steward paused requests on it. Manage usage: https://chatgpt.com/settings/usage. It resumes when a request goes through again (send a message, or Check on the Models page).",
    });
  } else if (plan?.status === "needs_signin") {
    out.push({ key: "chatgpt", kind: "chatgpt", title: "Signed out of ChatGPT", detail: "Steward can't use your ChatGPT plan until you sign in again: Connectors → Models → ChatGPT → Continue with ChatGPT." });
  }
  if (src.dailyBudgetUsd) {
    const budget = src.dailyBudgetUsd();
    const tz = (await getProfile(db)).timezone;
    const spent = await spendSince(db, localToDate(localDate(now, tz), "00:00", tz));
    if (spent >= budget) out.push(budgetProblem(budget));
  }
  return out;
}

export const budgetProblem = (budget: number): ProblemInput => ({
  key: "budget",
  kind: "budget",
  title: "Daily AI budget reached",
  detail: `Today's spend hit the $${budget.toFixed(2)} cap, so smart replies and background AI work are paused until tomorrow. Raise the cap in Settings → AI spending limits if you need more today.`,
});

// ---------- Background job failure counter ----------

export interface FailureHooks {
  /** Consecutive failures before alerting. */
  threshold?: number;
  onFailing: (queue: string, failures: number, err: unknown) => void | Promise<void>;
  onRecovered: (queue: string) => void | Promise<void>;
  /** Errors that aren't the job's fault (e.g. the spend cap): reported, not counted. */
  classify?: (err: unknown) => "count" | "ignore";
}

/**
 * Wrap a job handler with a consecutive-failure counter. The error is rethrown so pg-boss still
 * retries; from `threshold` failures in a row `onFailing` fires on each failure (Alerts applies the cooldown), and the next
 * success calls `onRecovered`.
 */
export function trackFailures<A extends unknown[], R>(queue: string, handler: (...args: A) => Promise<R>, hooks: FailureHooks): (...args: A) => Promise<R> {
  const threshold = hooks.threshold ?? 3;
  let failures = 0;
  return async (...args: A) => {
    try {
      const r = await handler(...args);
      if (failures >= threshold) await Promise.resolve(hooks.onRecovered(queue)).catch(() => {});
      failures = 0;
      return r;
    } catch (err) {
      if ((hooks.classify?.(err) ?? "count") === "count") {
        failures++;
        if (failures >= threshold) await Promise.resolve(hooks.onFailing(queue, failures, err)).catch(() => {});
      }
      throw err;
    }
  };
}

export const jobProblem = (queue: string, failures: number, err: unknown): ProblemInput => ({
  key: `job:${queue}`,
  kind: "job",
  title: `Background job "${queue}" keeps failing`,
  detail: `It failed ${failures} times in a row. Last error: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
});
