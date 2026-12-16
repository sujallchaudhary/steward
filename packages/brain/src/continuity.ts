/**
 * Conversation continuity: what the chat remembers beyond the replayed history.
 *
 *  - Rolling checkpoint (after OpenClaw's compaction checkpoints): once 30+ messages have piled up
 *    past the last checkpoint (or the replay window has dropped messages no checkpoint covers),
 *    the cheap model writes fixed sections: current topics, pending asks, decisions and exact
 *    identifiers. The output is validated in code (no empty section; every identifier must appear
 *    verbatim in the source), retried once with the problems listed, else skipped. Runs after the
 *    reply is sent, never on the hot path.
 *  - Day summary: one per local day from the nightly maintenance job: decisions, commitments,
 *    open loops.
 *
 * Both read only user and assistant chat text (`summarySource`: no tool output, no proactive sends,
 * untrusted blocks stripped), run on the classify route and stay inside the background allowance.
 */
import {
  type ConversationSummary,
  getCursor,
  getProfile,
  historyWindowStartId,
  lastMessageId,
  latestCheckpoint,
  localDate,
  localToDate,
  messagesAfter,
  saveSummary,
  setCursor,
  spendSince,
  summarySource,
  daySummaryFor,
  type SourceMessage,
} from "@steward/core";
import { z } from "zod";
import { type LlmDeps, structured } from "./llm.ts";
import { ROUTES, worstCaseUsd } from "./models.ts";
import { PROACTIVE_ROUTES } from "./observer.ts";

export const CHECKPOINT_EVERY = 30;
/** Most messages one checkpoint reads (the first one on an old log covers only the latest stretch). */
const CHECKPOINT_MAX = 80;
/** After a failed attempt, wait for this many new messages before trying again. */
const RETRY_AFTER = 10;
export const CHECKPOINT_ATTEMPT_CURSOR = "conversation-checkpoint-attempt";
const MSG_CHARS = 1_500;

export type BackgroundDeps = LlmDeps & { proactiveBudgetUsd?: number };

const section = (what: string) => z.array(z.string()).describe(`${what}. Write ["none"] when there is nothing.`);
const CheckpointSchema = z.object({
  topics: section("What the conversation is currently about, one short line each"),
  pending_asks: section("Things the user asked for that are not done yet, each with any deadline"),
  decisions: section("Decisions the user made (what, and why if stated)"),
  identifiers: section(
    "Exact identifiers copied character for character from the messages: names, numbers, dates, ids, amounts, URLs",
  ),
});
type Checkpoint = z.infer<typeof CheckpointSchema>;

const CHECKPOINT_SYSTEM = `You keep a running checkpoint of a conversation between a user and their personal assistant, so the assistant can continue it after older messages are no longer shown.

From the numbered messages, fill each section with short, factual lines:
- topics: what the conversation is about right now.
- pending_asks: what the user asked for that has not been done or answered yet.
- decisions: what the user decided.
- identifiers: names, numbers, dates, ids and amounts exactly as written in the messages (copy them verbatim; never reformat or invent).

Only use what the messages say. Every section needs at least one line; write "none" when there is nothing.`;

const DaySchema = z.object({
  decisions: z.array(z.string()).describe("Decisions the user made that day"),
  commitments: z.array(z.string()).describe("What the user (or the assistant on their behalf) committed to, with dates"),
  open_loops: z.array(z.string()).describe("Questions, asks and threads left unresolved at the end of the day"),
});
type DaySummary = z.infer<typeof DaySchema>;

const DAY_SYSTEM = `You write a short end-of-day record of a conversation between a user and their personal assistant: decisions, commitments and open loops. Short factual lines in the user's terms, exact names, numbers and dates. Only what the messages say; empty lists are fine.`;

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
const isNone = (s: string) => /^\(?(none|n\/a|nothing)\)?\.?$/i.test(s.trim());

/** Problems with a checkpoint (empty list = valid). Identifiers must appear verbatim in the source. */
export function checkpointProblems(c: Checkpoint, sourceText: string): string[] {
  const problems: string[] = [];
  for (const key of ["topics", "pending_asks", "decisions", "identifiers"] as const) {
    const items = c[key];
    if (!items.length || items.some((i) => !i.trim())) problems.push(`"${key}" must have at least one non-empty line ("none" if nothing)`);
  }
  const source = norm(sourceText);
  const missing = c.identifiers.filter((i) => i.trim() && !isNone(i) && !source.includes(norm(i)));
  if (missing.length) problems.push(`these identifiers do not appear verbatim in the messages: ${missing.map((m) => JSON.stringify(m)).join(", ")}`);
  if (c.topics.every(isNone)) problems.push(`"topics" must name at least one topic`);
  return problems;
}

const line = (label: string, items: string[]) => {
  const real = items.map((i) => i.trim()).filter((i) => i && !isNone(i));
  return `${label}: ${real.length ? real.join("; ") : "none"}`;
};

export function renderCheckpoint(c: Checkpoint): string {
  return [line("Topics", c.topics), line("Pending asks", c.pending_asks), line("Decisions", c.decisions), line("Exact identifiers", c.identifiers)].join("\n");
}

export function renderDaySummary(d: DaySummary): string {
  if (![...d.decisions, ...d.commitments, ...d.open_loops].some((i) => i.trim() && !isNone(i))) return "Quiet day: no decisions, commitments or open loops.";
  return [line("Decisions", d.decisions), line("Commitments", d.commitments), line("Open loops", d.open_loops)].join("\n");
}

const transcript = (rows: SourceMessage[]) => rows.map((m) => `[${m.id}] ${m.role}: ${m.content.slice(0, MSG_CHARS)}`).join("\n");

async function withinAllowance(deps: BackgroundDeps, now: Date, inputChars: number): Promise<boolean> {
  const tz = (await getProfile(deps.db)).timezone;
  const dayStart = localToDate(localDate(now, tz), "00:00", tz);
  const worst = 2 * worstCaseUsd(ROUTES.classify, Math.ceil(inputChars / 3) + 1_000); // a retry may double it
  return (await spendSince(deps.db, dayStart, PROACTIVE_ROUTES)) + worst <= (deps.proactiveBudgetUsd ?? 0.5);
}

export interface CheckpointResult {
  saved?: ConversationSummary;
  skipped?: "not_due" | "busy" | "backoff" | "nothing" | "allowance" | "invalid" | "error";
}

let running = false;

/** Write a checkpoint when one is due (see module doc). Safe to call after every reply. */
export async function checkpointIfDue(deps: BackgroundDeps, opts: { keep?: number; now?: Date } = {}): Promise<CheckpointResult> {
  if (running) return { skipped: "busy" };
  running = true;
  try {
    return await checkpoint(deps, opts.now ?? (deps.now ?? (() => new Date()))(), opts.keep ?? 20);
  } finally {
    running = false;
  }
}

async function checkpoint(deps: BackgroundDeps, now: Date, keep: number): Promise<CheckpointResult> {
  const { db } = deps;
  const lastTo = (await latestCheckpoint(db))?.toMessageId ?? 0;
  const newCount = await messagesAfter(db, lastTo);
  const windowStart = await historyWindowStartId(db, keep);
  const dropped = windowStart !== undefined && windowStart > lastTo + 1;
  if (newCount < CHECKPOINT_EVERY && !dropped) return { skipped: "not_due" };

  const upto = await lastMessageId(db);
  const attempted = await getCursor(db, CHECKPOINT_ATTEMPT_CURSOR);
  if (attempted > lastTo && upto < attempted + RETRY_AFTER) return { skipped: "backoff" };

  const rows = await summarySource(db, { afterId: lastTo, uptoId: upto, latest: true, limit: CHECKPOINT_MAX });
  if (rows.filter((r) => r.role === "user").length < 2) {
    await setCursor(db, CHECKPOINT_ATTEMPT_CURSOR, upto);
    return { skipped: "nothing" };
  }
  const text = transcript(rows);
  if (!(await withinAllowance(deps, now, text.length))) return { skipped: "allowance" };

  const user = `Messages:\n${text}`;
  let problems: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    let out: Checkpoint;
    try {
      out = await structured(
        { ...deps, now: () => now },
        {
          route: ROUTES.classify,
          routeName: "conversation_checkpoint",
          system: CHECKPOINT_SYSTEM,
          user: problems.length ? `${user}\n\nYour previous checkpoint had problems; fix them:\n- ${problems.join("\n- ")}` : user,
          schema: CheckpointSchema,
        },
      );
    } catch {
      problems = ["the previous answer could not be read; answer with the four sections"];
      continue;
    }
    problems = checkpointProblems(out, rows.map((r) => r.content).join("\n"));
    if (!problems.length) {
      const saved = await saveSummary(db, { kind: "checkpoint", fromMessageId: rows[0]!.id, toMessageId: upto, content: renderCheckpoint(out) }, now);
      return { saved };
    }
  }
  await setCursor(db, CHECKPOINT_ATTEMPT_CURSOR, upto);
  return { skipped: "invalid" };
}

const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

export interface DaySummaryResult {
  day: string;
  saved?: ConversationSummary;
  skipped?: "exists" | "quiet" | "allowance" | "invalid";
}

/** One summary for a local day (idempotent). Needs at least two user messages that day. */
export async function summariseDay(deps: BackgroundDeps, day: string, now: Date): Promise<DaySummaryResult> {
  const { db } = deps;
  if (await daySummaryFor(db, day)) return { day, skipped: "exists" };
  const tz = (await getProfile(db)).timezone;
  const rows = await summarySource(db, { from: localToDate(day, "00:00", tz), to: localToDate(nextDay(day), "00:00", tz), limit: 300 });
  if (rows.filter((r) => r.role === "user").length < 2) return { day, skipped: "quiet" };
  const text = transcript(rows);
  if (!(await withinAllowance(deps, now, text.length))) return { day, skipped: "allowance" };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = await structured(
        { ...deps, now: () => now },
        { route: ROUTES.classify, routeName: "day_summary", system: DAY_SYSTEM, user: `Day: ${day}\n\nMessages:\n${text}`, schema: DaySchema },
      );
      if ([...out.decisions, ...out.commitments, ...out.open_loops].some((i) => !i.trim())) continue;
      const saved = await saveSummary(
        db,
        { kind: "day", day, fromMessageId: rows[0]!.id, toMessageId: rows.at(-1)!.id, content: renderDaySummary(out) },
        now,
      );
      return { day, saved };
    } catch {
      // unreadable output or refusal: one retry, then skip (tomorrow's run tries again)
    }
  }
  return { day, skipped: "invalid" };
}

/** Summaries for the last `days` local days before today that don't have one yet (nightly job). */
export async function summariseRecentDays(deps: BackgroundDeps, now: Date, days = 3): Promise<DaySummaryResult[]> {
  const tz = (await getProfile(deps.db)).timezone;
  const out: DaySummaryResult[] = [];
  for (let back = days; back >= 1; back--) {
    out.push(await summariseDay(deps, localDate(new Date(now.getTime() - back * 86_400_000), tz), now));
  }
  return out;
}
