/** Runtime side of the approval gate: who executes what, and how requests reach the user. */
import type { Notifier } from "@steward/brain";
import { type Approval, type DB, type Executor, decideApproval, setApprovalMessage, shortId } from "@steward/core";
import {
  type CalendarApi,
  type GoogleConfig,
  type StewardEventChange,
  type StewardEventInput,
  changeStewardEvent,
  insertFocusBlocks,
  insertStewardEvent,
  syncGoogleCalendar,
} from "./integrations/google.ts";
import type { IntegrationStore } from "./integrations/store.ts";

/** Connected apps (mcp-client.ts): runs an approved `mcp_call` (exact tool + arguments, re-checked). */
export interface McpCallRunner {
  runApproved(payload: Record<string, unknown>): Promise<string>;
}

export function executors(deps: { google: GoogleConfig; store: IntegrationStore; db?: DB; calendarApi?: CalendarApi; mcp?: McpCallRunner }): Record<string, Executor> {
  // After a calendar write, refresh the local mirror so calendar_events / find_free_time see it right away.
  const thenSync = async (result: string) => {
    if (deps.db) await syncGoogleCalendar(deps.google, deps.store, deps.db).catch(() => {});
    return result;
  };
  return {
    calendar_blocks: (payload, approval) =>
      insertFocusBlocks(deps.google, deps.store, (payload.blocks ?? []) as Array<{ title: string; start: string; end: string }>, approval.id, deps.calendarApi).then(thenSync),
    calendar_event: (payload, approval) =>
      insertStewardEvent(deps.google, deps.store, payload.event as StewardEventInput, approval.id, deps.calendarApi).then(thenSync),
    calendar_change: (payload) => changeStewardEvent(deps.google, deps.store, payload.change as StewardEventChange, deps.calendarApi).then(thenSync),
    ...(deps.mcp && { mcp_call: (payload: Record<string, unknown>) => deps.mcp!.runApproved(payload) }),
  };
}

export async function sendApprovalRequest(notifier: Notifier, db: DB, id: string, summary: string): Promise<void> {
  const ref = shortId(id);
  const msgId = await notifier.send(`🔐 Needs your OK\n${summary}`, [
    [
      { text: "✅ Approve", data: `a:${ref}:yes` },
      { text: "❌ No", data: `a:${ref}:no` },
    ],
  ]);
  await setApprovalMessage(db, id, msgId);
}

export function decide(deps: { db: DB; google: GoogleConfig; store: IntegrationStore; calendarApi?: CalendarApi; mcp?: McpCallRunner; now?: () => Date }) {
  return (id: string, decision: "approve" | "decline"): Promise<Approval> => decideApproval(deps.db, id, decision, executors(deps), (deps.now ?? (() => new Date()))());
}
