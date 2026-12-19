/**
 * First-run setup ("Get started" in the dashboard): which steps are done, computed only from what
 * already exists (the profile and the connector list), so there is no separate state to drift.
 * Required: your name, an AI model, a chat app. Extras (calendar, voice, web search) never block.
 */
import { type DB, getProfile, updateProfile } from "@steward/core";
import type { Hono } from "hono";

export type SetupStepId = "profile" | "ai" | "chat";
export type SetupExtraId = "google" | "voice" | "exa";

export interface SetupStatus {
  steps: Array<{ id: SetupStepId; done: boolean }>;
  extras: Array<{ id: SetupExtraId; done: boolean }>;
  /** Every required step is done. */
  complete: boolean;
  /** The user finished or dismissed Get started. */
  finished: boolean;
  /** Prefill for the first step. */
  displayName: string | null;
  timezone: string;
}

type ConnectorLike = { id: string; status: string };

/** Pure: steps from a profile and the connector list (as shown on the Connectors page). */
export function computeSetupStatus(
  profile: { timezone: string; settings: { displayName?: string; setupFinishedAt?: string | null } },
  connectors: ConnectorLike[],
  /** "AI model connected" from Connectors → Models: a selection whose last check is ok or unchecked. */
  aiReady?: boolean,
): SetupStatus {
  const connected = (id: string) => connectors.some((c) => c.id === id && c.status === "connected");
  const displayName = profile.settings.displayName?.trim() || null;
  const steps: SetupStatus["steps"] = [
    { id: "profile", done: Boolean(displayName) },
    { id: "ai", done: aiReady ?? connected("claude") },
    { id: "chat", done: connected("telegram") || connected("whatsapp") },
  ];
  return {
    steps,
    extras: (["google", "voice", "exa"] as const).map((id) => ({ id, done: connected(id) })),
    complete: steps.every((s) => s.done),
    finished: Boolean(profile.settings.setupFinishedAt),
    displayName,
    timezone: profile.timezone,
  };
}

/** GET /setup (status) and POST /setup/finish, on the authenticated /api app. */
export function mountSetupRoutes(api: Hono, deps: { db: DB; now: () => Date; connectors: () => Promise<ConnectorLike[]>; aiReady?: () => boolean }) {
  const status = async () => computeSetupStatus(await getProfile(deps.db), await deps.connectors(), deps.aiReady?.());
  api.get("/setup", async (c) => c.json(await status()));
  api.post("/setup/finish", async (c) => {
    await updateProfile(deps.db, { settings: { setupFinishedAt: deps.now().toISOString() } });
    return c.json(await status());
  });
}
