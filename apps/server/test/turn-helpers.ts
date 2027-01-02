/** Dashboard chat turns run in the background (chat-turns.ts): start one and wait for its outcome. */
import { expect } from "vitest";
import type { TurnSnapshot } from "../src/chat-turns.ts";

type App = { request: (path: string, init?: RequestInit) => Response | Promise<Response> };

/** Poll GET /api/chat/turns/:id until the turn has finished. */
export async function waitForTurn(app: App, cookie: string, turnId: string): Promise<TurnSnapshot> {
  for (let i = 0; i < 400; i++) {
    const t = (await (await app.request(`/api/chat/turns/${turnId}`, { headers: { cookie } })).json()) as TurnSnapshot;
    if (t.status !== "running") return t;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`turn ${turnId} never finished`);
}

/** A 202 from POST /api/chat → the finished turn. */
export async function finishedTurn(app: App, cookie: string, res: Response): Promise<TurnSnapshot> {
  expect(res.status).toBe(202);
  const { turnId } = (await res.json()) as { turnId: string };
  return waitForTurn(app, cookie, turnId);
}
