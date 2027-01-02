/**
 * Pure helpers for "Continue with ChatGPT" (no React): the usage link, a quick check of the pasted
 * callback address before it goes to the server (the server checks it again, with the live state),
 * and what to show near the composer. Unit-tested in apps/web/test/chatgpt.test.ts.
 */
import type { ModelConnection, ModelsView } from "./api.ts";

/** ChatGPT Settings → Usage (review usage and Steward's limits). */
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

/** What the owner's browser lands on after signing in; only the port may differ on later sign-ins, Steward always uses 1455. */
export const CHATGPT_CALLBACK_PREFIX = "http://127.0.0.1:1455/auth/callback";

/**
 * A quick look at the pasted address: null when it looks right, else what's wrong (the same words
 * the server would use). The server still validates host, port, path and the single-use state.
 */
export function callbackProblem(raw: string): string | null {
  const text = raw.trim();
  if (!text) return "Paste the address from the tab that didn't load.";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "That isn't a web address. Copy the whole address from the browser's address bar.";
  }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.port !== "1455") {
    return "That isn't the address ChatGPT sends you back to (it starts with http://127.0.0.1:1455/auth/callback).";
  }
  if (url.pathname !== "/auth/callback") return "That doesn't look like the ChatGPT sign-in return page.";
  if (url.searchParams.get("error") === "access_denied") return "ChatGPT sign-in was cancelled, or plan usage wasn't allowed.";
  if (!url.searchParams.get("state")) return "The address is missing part of the sign-in. Copy all of it, including everything after the ?.";
  if (!url.searchParams.get("code") && !url.searchParams.get("error")) return "That address has no sign-in code. Copy all of it, including everything after the ?.";
  return null;
}

export type PlanState = "using" | "limited" | "signed_out" | "disabled";

/** The ChatGPT connection the active selection runs on, if any. */
export function selectedPlan(view: ModelsView | undefined): ModelConnection | undefined {
  const sel = view?.selection;
  const c = sel ? view?.connections.find((x) => x.id === sel.connectionId) : undefined;
  return c?.provider === "chatgpt" ? c : undefined;
}

/** What the composer line says while the selection is on the ChatGPT plan (null = not on it). */
export function planState(view: ModelsView | undefined): PlanState | null {
  const c = selectedPlan(view);
  if (!c) return null;
  if (!c.plan?.signedIn || c.status === "needs_signin") return "signed_out";
  if (!c.plan.planUsage) return "disabled";
  if (c.plan.limited || c.status === "usage_limit") return "limited";
  return "using";
}

export const PLAN_TEXT: Record<PlanState, string> = {
  using: "Using ChatGPT plan",
  limited: "Usage limit reached",
  signed_out: "Signed out of ChatGPT",
  disabled: "ChatGPT plan usage is off",
};

/** The connection whose one-time welcome is still to show. */
export const pendingWelcome = (view: ModelsView | undefined): ModelConnection | undefined => view?.connections.find((c) => c.provider === "chatgpt" && c.plan?.welcomePending);

/** A ChatGPT connection signed in after `sinceMs` (the same-machine sign-in finished by itself). */
export function signedInSince(view: ModelsView | undefined, sinceMs: number): ModelConnection | undefined {
  return view?.connections.find((c) => c.provider === "chatgpt" && c.plan?.signedIn && c.checkedAt && Date.parse(c.checkedAt) >= sinceMs);
}
