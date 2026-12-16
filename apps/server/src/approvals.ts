/** Runtime side of the approval gate: who executes what, and how requests reach the user. */
import type { Notifier } from "@steward/brain";
import { type Approval, type DB, type Executor, decideApproval, setApprovalMessage, shortId } from "@steward/core";
import { type GoogleConfig, insertFocusBlocks } from "./integrations/google.ts";
import type { IntegrationStore } from "./integrations/store.ts";

export function executors(deps: { google: GoogleConfig; store: IntegrationStore }): Record<string, Executor> {
  return {
    calendar_blocks: (payload, approval) =>
      insertFocusBlocks(deps.google, deps.store, (payload.blocks ?? []) as Array<{ title: string; start: string; end: string }>, approval.id),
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

export function decide(deps: { db: DB; google: GoogleConfig; store: IntegrationStore }) {
  return (id: string, decision: "approve" | "decline"): Promise<Approval> => decideApproval(deps.db, id, decision, executors(deps));
}
