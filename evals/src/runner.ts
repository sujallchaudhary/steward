/** Runs scenarios against the real agent on a fresh in-process Postgres each. */
import type { ClaudeClient } from "@steward/brain";
import { respond } from "@steward/brain";
import { localToDate, spendSince, toolCalls, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { asc, gt, sql } from "drizzle-orm";
import { type Judge, judgeReply } from "./judge.ts";
import type { EvalContext, FailureClass, Scenario, TurnResult } from "./scenario.ts";

export interface CheckOutcome {
  name: string;
  pass: boolean;
  failure: FailureClass;
  detail?: string;
}
export interface ScenarioResult {
  id: string;
  tags: string[];
  pass: boolean;
  checks: CheckOutcome[];
  replies: string[];
  costUsd: number;
  ms: number;
  error?: string;
}

export interface RunOptions {
  client: ClaudeClient;
  judge?: Judge;
  /** Chat model to evaluate (default ROUTES.chat). */
  chatModel?: string;
  /** Run with deferred tools (tool search; Claude API only). */
  deferTools?: boolean;
}

export async function runScenario(s: Scenario, opts: RunOptions): Promise<ScenarioResult> {
  const started = Date.now();
  const { db, close } = await createTestDb();
  const tz = s.timezone ?? "Asia/Kolkata";
  const [day, time] = s.now.split("T");
  const now = localToDate(day!, time!.slice(0, 5), tz);
  try {
    await updateProfile(db, { timezone: tz, onboardedAt: now, manualMd: "- Prefers short, direct replies." });
    await s.seed?.(db, now);
    const turns: TurnResult[] = [];
    let clock = now.getTime();
    for (const text of s.turns) {
      const [{ maxId } = { maxId: 0 }] = await db.select({ maxId: sql<number>`coalesce(max(${toolCalls.id}), 0)::int` }).from(toolCalls);
      const reply = await respond(
        {
          db,
          client: opts.client,
          chatModel: opts.chatModel,
          deferTools: opts.deferTools,
          now: () => new Date(clock),
          dailyBudgetUsd: 5,
          capture: async (url) => `Saved: 1a2b3c4d article "Example article" (12m) → queued (url: ${url})`,
          recommend: async () => "Saved 1 suggestion awaiting approval: • 9f8e7d6c project: Exercism Rust track",
        },
        text,
      );
      const calls = await db.select().from(toolCalls).where(gt(toolCalls.id, maxId)).orderBy(asc(toolCalls.id));
      turns.push({ reply: reply.text, tools: calls.map((c) => ({ tool: c.tool, input: c.input, ok: c.ok, result: c.result })) });
      clock += 2 * 60_000;
    }
    const ctx: EvalContext = { db, now, turns, tools: turns.flatMap((t) => t.tools), last: turns.at(-1)! };
    const checks: CheckOutcome[] = [];
    for (const c of s.checks) {
      try {
        const r = await c.run(ctx);
        checks.push({ name: c.name, pass: r === true, failure: c.failure, ...(r !== true && { detail: typeof r === "string" ? r : "failed" }) });
      } catch (err) {
        checks.push({ name: c.name, pass: false, failure: c.failure, detail: `check threw: ${(err as Error).message}` });
      }
    }
    if (s.judge && opts.judge) {
      const verdict = await judgeReply(opts.judge, { scenario: s, ctx });
      checks.push({ name: "judge", pass: verdict.pass, failure: s.judge.failure, ...(!verdict.pass && { detail: verdict.reason }) });
    }
    const cost = await spendSince(db, new Date(0));
    return { id: s.id, tags: s.tags, pass: checks.every((c) => c.pass), checks, replies: turns.map((t) => t.reply), costUsd: cost, ms: Date.now() - started };
  } catch (err) {
    return { id: s.id, tags: s.tags, pass: false, checks: [], replies: [], costUsd: 0, ms: Date.now() - started, error: (err as Error).message };
  } finally {
    await close();
  }
}
