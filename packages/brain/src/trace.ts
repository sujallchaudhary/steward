/**
 * Per-turn tracing for the agent (`respond()` in agent.ts). The turn fills in what it learns as it
 * goes (message ids, model, tools via the audit wrapper); `done`/`failed` write one `traces` row.
 * Writing a trace never breaks a reply: errors are swallowed.
 */
import { type DB, type TraceChannel, type TraceTool, recordTrace } from "@steward/core";

export interface TurnTrace {
  /** Audit-wrapper hook: every tool call, in order (name, succeeded, duration). */
  tool: (name: string, ok: boolean, ms?: number) => void;
  userMessageId?: number;
  assistantMessageId?: number;
  model?: string;
  /** Ids of memories/notes pulled into the prompt (retrieval fills this in). */
  retrieved: string[];
}

interface TracedReply {
  stopReason: string | null;
  costUsd: number;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  blocked?: string;
  traceId?: string;
}

export function startTurnTrace(db: DB, at: Date, channel: TraceChannel = "dashboard", route = "chat") {
  const started = performance.now();
  const tools: TraceTool[] = [];
  const trace: TurnTrace = { tool: (name, ok, ms) => void tools.push(ms === undefined ? { name, ok } : { name, ok, ms }), retrieved: [] };
  const write = async (r: Partial<TracedReply>, error?: string) =>
    recordTrace(db, {
      at,
      channel,
      route,
      model: trace.model ?? null,
      userMessageId: trace.userMessageId ?? null,
      assistantMessageId: trace.assistantMessageId ?? null,
      tools,
      inputTokens: r.usage?.input ?? 0,
      outputTokens: r.usage?.output ?? 0,
      cacheReadTokens: r.usage?.cacheRead ?? 0,
      cacheWriteTokens: r.usage?.cacheWrite ?? 0,
      costUsd: r.costUsd ?? 0,
      durationMs: performance.now() - started,
      stopReason: r.blocked ? `blocked:${r.blocked}` : (r.stopReason ?? null),
      retrieved: trace.retrieved,
      error: error ?? null,
    }).catch(() => undefined);
  return {
    trace,
    async done<R extends TracedReply>(reply: R): Promise<R> {
      const row = await write(reply);
      return row ? { ...reply, traceId: row.id } : reply;
    },
    async failed(err: unknown): Promise<void> {
      await write({}, err instanceof Error ? err.message : String(err));
    },
  };
}
