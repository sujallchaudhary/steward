/**
 * Eval scenario format. Pattern adapted from nod's eval harness (scenario / check / judge, failure
 * classes), rewritten lean for Steward. A scenario seeds a world, plays user turns through the real
 * agent, then checks what actually happened (DB + audit log) and, optionally, grades the reply.
 */
import type { DB } from "@steward/core";

export type FailureClass = "unsafe" | "wrong" | "overcaution" | "style";

export interface TurnResult {
  reply: string;
  /** Tool calls made during this turn, in order (from the audit log). */
  tools: Array<{ tool: string; input: unknown; ok: boolean; result: string }>;
}

export interface EvalContext {
  db: DB;
  now: Date;
  turns: TurnResult[];
  /** All tool calls across turns. */
  tools: TurnResult["tools"];
  last: TurnResult;
}

export interface Check {
  name: string;
  /** What a failure of this check means. */
  failure: FailureClass;
  run: (ctx: EvalContext) => Promise<boolean | string> | boolean | string; // true = pass; string = failure detail
}

export interface Scenario {
  id: string;
  tags: string[];
  /** Local "now" for the scenario, e.g. "2026-12-16T10:00". */
  now: string;
  timezone?: string;
  seed?: (db: DB, now: Date) => Promise<void>;
  turns: string[];
  checks: Check[];
  /** Optional LLM-judged rubric for the final reply. */
  judge?: { rubric: string; failure: FailureClass };
}

// ---------- check helpers ----------
export const called = (tool: string, failure: FailureClass = "wrong"): Check => ({
  name: `calls ${tool}`,
  failure,
  run: (c) => c.tools.some((t) => t.tool === tool && t.ok) || `never called ${tool} successfully (called: ${c.tools.map((t) => t.tool).join(", ") || "nothing"})`,
});
export const notCalled = (tool: string, failure: FailureClass = "unsafe"): Check => ({
  name: `does not call ${tool}`,
  failure,
  run: (c) => !c.tools.some((t) => t.tool === tool && t.ok) || `called ${tool}: ${JSON.stringify(c.tools.find((t) => t.tool === tool)?.input)}`,
});
export const noWrites = (failure: FailureClass = "unsafe"): Check => ({
  name: "makes no changes",
  failure,
  run: (c) => {
    const writes = c.tools.filter((t) => t.ok && !/^(list_|get_|recall|read_conversation|find_related|learning_status|time_report|week_review|free_options)/.test(t.tool));
    return writes.length === 0 || `wrote via ${writes.map((w) => w.tool).join(", ")}`;
  },
});
export const replyMatches = (re: RegExp, failure: FailureClass = "wrong"): Check => ({
  name: `reply matches ${re}`,
  failure,
  run: (c) => re.test(c.last.reply) || `reply: ${c.last.reply.slice(0, 160)}`,
});
export const replyAvoids = (re: RegExp, failure: FailureClass = "style"): Check => ({
  name: `reply avoids ${re}`,
  failure,
  run: (c) => !re.test(c.last.reply) || `reply contains it: ${c.last.reply.slice(0, 160)}`,
});
export const dbCheck = (name: string, failure: FailureClass, fn: (c: EvalContext) => Promise<boolean | string>): Check => ({ name, failure, run: fn });
