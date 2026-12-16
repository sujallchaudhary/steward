/**
 * Turn a real agent turn into an eval scenario skeleton:
 *   npm run eval:from-trace -- <traceId or prefix>
 * Reads the trace (DATABASE_URL), the conversation just before it and the tools it called, and
 * prints a scenario to paste into evals/scenarios/index.ts: the earlier messages become the seed,
 * the traced user message becomes the turn, the tools become `called(...)` checks, and the judge
 * rubric is a TODO. No model calls; costs nothing.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type StoredMessage, type Trace, connect, formatLocal, getProfile, getTrace, localDate, shortId, traceConversation } from "@steward/core";

export interface TraceConversation {
  history: StoredMessage[];
  user: StoredMessage | null;
  reply: StoredMessage | null;
}

const q = (s: string) => JSON.stringify(s);

/** The scenario as TypeScript source (an object literal for the `scenarios` array). */
export function scenarioFromTrace(trace: Trace, conv: TraceConversation, tz: string): string {
  const anchor = conv.user?.createdAt ?? trace.createdAt;
  const now = `${localDate(anchor, tz)}T${formatLocal(anchor, tz).slice(-5)}`;
  const id = `trace-${shortId(trace.id)}`;
  const rating = trace.feedback ? ` · ${trace.feedback === "up" ? "👍" : "👎"}${trace.feedbackNote ? ` ${q(trace.feedbackNote)}` : ""}` : "";

  const seed = conv.history.map((m) => {
    const ago = Math.max(1, anchor.getTime() - m.createdAt.getTime());
    const args = [q(m.role), q(m.content), "undefined", `new Date(now.getTime() - ${ago})`, ...(m.source === "proactive" ? [q("proactive")] : [])];
    return `      await appendMessage(db, ${args.join(", ")});`;
  });

  const okTools = [...new Set(trace.tools.filter((t) => t.ok).map((t) => t.name))];
  const failed = [...new Set(trace.tools.filter((t) => !t.ok).map((t) => t.name))].filter((n) => !okTools.includes(n));
  const checks = okTools.length
    ? okTools.map((n) => `      called(${q(n)}),`)
    : ["      noWrites(), // TODO: no tools were called in the trace; keep this only if that was right"];
  if (failed.length) checks.push(`      // Failed in the trace: ${failed.join(", ")}. Add called(...) if the fix should make them succeed.`);
  checks.push("      // TODO: dbCheck(...) for the state the turn should leave behind; drop calls that were mistakes (use notCalled).");

  const turn = conv.user?.content ?? "TODO: the user's message (not found for this trace)";
  const replyLines = (conv.reply?.content ?? "(no reply stored)").split("\n").map((l) => `    //   ${l}`);

  return [
    `  // From trace ${shortId(trace.id)} (${trace.channel}, ${trace.model ?? "unknown model"}, ${trace.createdAt.toISOString()}${rating})`,
    `  // stop: ${trace.stopReason ?? "none"} · $${trace.costUsd.toFixed(4)} · ${trace.durationMs} ms${trace.error ? ` · error: ${trace.error.slice(0, 160)}` : ""}`,
    "  {",
    `    id: ${q(id)},`,
    `    tags: ["from-trace"],`,
    `    now: ${q(now)},`,
    `    timezone: ${q(tz)},`,
    "    seed: async (db, now) => {",
    ...(seed.length ? ["      // The conversation just before the traced turn (replayed as history)."] : []),
    ...seed,
    "      // TODO: seed the tasks, goals, notes or memories this turn depended on.",
    "    },",
    `    turns: [${q(turn)}],`,
    "    checks: [",
    ...checks,
    "    ],",
    "    // Steward replied:",
    ...replyLines,
    `    judge: { rubric: ${q(`TODO: what a good reply does here${trace.feedbackNote ? ` (user's note: ${trace.feedbackNote})` : ""}.`)}, failure: "wrong" },`,
    "  },",
  ].join("\n");
}

async function main(idArg: string | undefined) {
  if (!idArg) {
    console.error("usage: npm run eval:from-trace -- <traceId>");
    process.exit(2);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set (put it in .env or the environment)");
    process.exit(2);
  }
  const database = connect(url);
  try {
    const trace = await getTrace(database.db, idArg);
    const conv = await traceConversation(database.db, trace);
    const tz = (await getProfile(database.db)).timezone;
    console.log("// Paste into the `scenarios` array in evals/scenarios/index.ts.");
    console.log("// Needs: appendMessage from @steward/core; called, notCalled, noWrites, dbCheck from ../src/scenario.ts.\n");
    console.log(scenarioFromTrace(trace, conv, tz));
  } finally {
    await database.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main(process.argv[2]);
