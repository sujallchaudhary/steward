/**
 * Learned routines: approval-gated "skills" (inspired by Hermes Agent's self-written skills, but a
 * routine only becomes active when the user confirms it, since a wrong assumption would otherwise
 * persist as easily as a useful one).
 *
 *  - Detection is code: a tool sequence that repeats across chat turns (traces), or the user saying
 *    "remember how to do this". The cheap model only names it and words the steps (brain/src/routines.ts),
 *    from the user's own messages and tool names, never from tool output.
 *  - Active routines are listed compactly in the state snapshot; `get_routine` returns the steps.
 *    A routine is a guide: it never grants permissions or skips approvals/quote checks.
 *  - Never deleted: rejected and retired routines are archived with a reason, so they're never re-proposed.
 */
import { and, asc, desc, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type RoutineOrigin, type RoutineStatus, type RoutineStep, messages, routineUses, routines, traces } from "../db/schema.ts";
import { containsSecret } from "./guardrails.ts";
import { resolveId } from "./ids.ts";

export type Routine = typeof routines.$inferSelect;

export class RoutineError extends Error {}

/** The routine tools themselves never count towards a learned sequence. */
export const ROUTINE_TOOLS = ["list_routines", "get_routine", "save_routine", "update_routine", "archive_routine"] as const;

export const ROUTINE_LIMITS = {
  name: 80,
  whenToUse: 200,
  steps: 12,
  stepText: 240,
  triggers: 5,
  /** Active routines listed in the state snapshot. */
  snapshot: 8,
} as const;

/** "Remember how to do this", "save this as a routine", "make that a routine". */
export const ROUTINE_PHRASE =
  /\b(?:remember how (?:to|i|we) (?:do|did|handle|handled) (?:this|that|it)|(?:save|make|turn|keep) (?:this|that|these steps|those steps) (?:in(?:to)? |as )?(?:a |my )?routine)\b/i;

const clip = (s: string, n: number) => s.trim().replace(/\s+/g, " ").slice(0, n);
const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export const toolSignature = (tools: Iterable<string>) => [...new Set(tools)].sort().join(",");
export function jaccard(a: Iterable<string>, b: Iterable<string>): number {
  const A = new Set(a);
  const B = new Set(b);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

export async function resolveRoutineId(db: DB, idOrPrefix: string): Promise<string> {
  return resolveId(db, routines, routines.id, idOrPrefix);
}

function cleanSteps(steps: RoutineStep[]): RoutineStep[] {
  return steps
    .map((s) => ({
      text: clip(s.text, ROUTINE_LIMITS.stepText),
      ...(s.tool && /^[a-z][a-z0-9_]{1,60}$/.test(s.tool) && { tool: s.tool }),
      ...(s.argsHint?.trim() && { argsHint: clip(s.argsHint, 160) }),
    }))
    .filter((s) => s.text.length >= 2)
    .slice(0, ROUTINE_LIMITS.steps);
}

function checkText(...parts: Array<string | null | undefined>) {
  if (parts.some((p) => p && containsSecret(p))) throw new RoutineError("That looks like a password, key or card number. Routines never store secrets.");
}

export interface ProposeRoutineInput {
  name: string;
  whenToUse?: string;
  triggers?: string[];
  steps: RoutineStep[];
  origin: RoutineOrigin;
  signature?: string | null;
  quote?: string | null;
  sourceMessageIds?: number[];
  sourceTraceIds?: string[];
  /** Background task that saved it (origin "task"). */
  agentTaskId?: string | null;
  /** Its steps overlap app/web/tool output the task read (warning badge). */
  fromUntrusted?: boolean;
}

/**
 * File a routine. Everything starts as a proposal the user confirms (dashboard-made ones are active
 * right away). A routine with the same name or a similar tool signature as any existing one (including
 * rejected and archived ones) is not filed again.
 */
export async function proposeRoutine(db: DB, input: ProposeRoutineInput, now: Date): Promise<{ routine: Routine; outcome: "proposed" | "active" | "duplicate" }> {
  const name = clip(input.name, ROUTINE_LIMITS.name);
  const steps = cleanSteps(input.steps);
  if (name.length < 3) throw new RoutineError("A routine needs a name.");
  if (!steps.length) throw new RoutineError("A routine needs at least one step.");
  const whenToUse = clip(input.whenToUse ?? "", ROUTINE_LIMITS.whenToUse);
  const triggers = (input.triggers ?? []).map((t) => clip(t, 80)).filter((t) => t.length >= 2).slice(0, ROUTINE_LIMITS.triggers);
  checkText(name, whenToUse, input.quote, ...triggers, ...steps.map((s) => `${s.text} ${s.argsHint ?? ""}`));

  const existing = await db.select().from(routines);
  const sig = input.signature ?? null;
  const same = existing.find(
    (r) => norm(r.name) === norm(name) || (sig && r.signature && jaccard(r.signature.split(","), sig.split(",")) >= 0.75),
  );
  if (same) return { routine: same, outcome: "duplicate" };

  // Dashboard-made ones are the owner's own; task-saved ones are active by the owner's decision (tagged, listed, one-click archive).
  const status: RoutineStatus = input.origin === "dashboard" || input.origin === "task" ? "active" : "proposed";
  const [routine] = await db
    .insert(routines)
    .values({
      name,
      whenToUse,
      triggers,
      steps,
      status,
      origin: input.origin,
      signature: sig,
      quote: input.quote ? clip(input.quote, 400) : null,
      sourceMessageIds: [...new Set(input.sourceMessageIds ?? [])].slice(0, 10),
      sourceTraceIds: [...new Set(input.sourceTraceIds ?? [])].slice(0, 10),
      agentTaskId: input.agentTaskId ?? null,
      fromUntrusted: input.fromUntrusted ?? false,
      confirmedAt: status === "active" ? now : null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return { routine: routine!, outcome: status };
}

async function load(db: DB, idOrPrefix: string): Promise<Routine> {
  const id = await resolveRoutineId(db, idOrPrefix);
  const [row] = await db.select().from(routines).where(eq(routines.id, id));
  if (!row) throw new RoutineError("routine not found");
  return row;
}

/** The user's decision on a proposal: confirm → active; reject → archived (reason rejected, never re-proposed). */
export async function decideRoutine(db: DB, idOrPrefix: string, decision: "confirm" | "reject", now: Date): Promise<Routine> {
  const r = await load(db, idOrPrefix);
  if (r.status !== "proposed") throw new RoutineError(`That routine isn't waiting for a decision (it's ${r.status}).`);
  const [row] = await db
    .update(routines)
    .set(
      decision === "confirm"
        ? { status: "active", confirmedAt: now, updatedAt: now }
        : { status: "archived", archivedAt: now, archivedReason: "rejected", updatedAt: now },
    )
    .where(eq(routines.id, r.id))
    .returning();
  return row!;
}

export async function archiveRoutine(db: DB, idOrPrefix: string, now: Date, reason = "user"): Promise<Routine> {
  const r = await load(db, idOrPrefix);
  if (r.status === "archived") return r;
  const [row] = await db
    .update(routines)
    .set({ status: "archived", archivedAt: now, archivedReason: r.status === "proposed" ? "rejected" : reason, updatedAt: now })
    .where(eq(routines.id, r.id))
    .returning();
  return row!;
}

/** Bring an archived routine back (the user chose it, so it's active). */
export async function restoreRoutine(db: DB, idOrPrefix: string, now: Date): Promise<Routine> {
  const r = await load(db, idOrPrefix);
  const [row] = await db
    .update(routines)
    .set({ status: "active", archivedAt: null, archivedReason: null, confirmedAt: r.confirmedAt ?? now, updatedAt: now })
    .where(eq(routines.id, r.id))
    .returning();
  return row!;
}

export interface RoutinePatch {
  name?: string;
  whenToUse?: string;
  triggers?: string[];
  steps?: RoutineStep[];
}

export async function updateRoutine(db: DB, idOrPrefix: string, patch: RoutinePatch, now: Date): Promise<Routine> {
  const r = await load(db, idOrPrefix);
  if (r.status === "archived") throw new RoutineError("That routine is archived; restore it first.");
  const set: Partial<typeof routines.$inferInsert> = { updatedAt: now };
  if (patch.name !== undefined) {
    set.name = clip(patch.name, ROUTINE_LIMITS.name);
    if (set.name.length < 3) throw new RoutineError("A routine needs a name.");
  }
  if (patch.whenToUse !== undefined) set.whenToUse = clip(patch.whenToUse, ROUTINE_LIMITS.whenToUse);
  if (patch.triggers !== undefined) set.triggers = patch.triggers.map((t) => clip(t, 80)).filter((t) => t.length >= 2).slice(0, ROUTINE_LIMITS.triggers);
  if (patch.steps !== undefined) {
    set.steps = cleanSteps(patch.steps);
    if (!set.steps.length) throw new RoutineError("A routine needs at least one step.");
  }
  checkText(set.name, set.whenToUse, ...(set.triggers ?? []), ...(set.steps ?? []).map((s) => `${s.text} ${s.argsHint ?? ""}`));
  const [row] = await db.update(routines).set(set).where(eq(routines.id, r.id)).returning();
  return row!;
}

export async function getRoutine(db: DB, idOrPrefix: string): Promise<Routine> {
  return load(db, idOrPrefix);
}

export async function listRoutines(db: DB, statuses: RoutineStatus[] = ["proposed", "active"]): Promise<Routine[]> {
  return db.select().from(routines).where(inArray(routines.status, statuses)).orderBy(desc(routines.timesUsed), asc(routines.createdAt));
}

/** Active routines, most used first (for the state snapshot). */
export async function activeRoutines(db: DB, limit: number = ROUTINE_LIMITS.snapshot): Promise<Routine[]> {
  return db
    .select()
    .from(routines)
    .where(eq(routines.status, "active"))
    .orderBy(desc(routines.timesUsed), desc(routines.lastUsedAt), asc(routines.createdAt))
    .limit(limit);
}

/** One line per active routine for the state snapshot: "id · name: when to use" (≤ 1 line each, capped). */
export function routineSnapshotLines(rows: Routine[]): string[] {
  return rows.slice(0, ROUTINE_LIMITS.snapshot).map((r) => {
    const line = `• ${r.id.slice(0, 8)} · ${r.name}${r.whenToUse ? `: ${r.whenToUse}` : ""}`.replace(/\s+/g, " ");
    return line.length > 140 ? `${line.slice(0, 139)}…` : line;
  });
}

// ---------- Use counting ----------
/** get_routine was called (credited to times_used once its chat turn is known to have completed). */
export async function recordRoutineFetch(db: DB, routineId: string, now: Date): Promise<void> {
  await db.insert(routineUses).values({ routineId, fetchedAt: now });
}

const SETTLE_AFTER_MS = 60 * 60_000;
const TRACE_SLACK_MS = 5_000;

/**
 * Credit fetches to `times_used`: a fetch counts when it falls inside a chat turn (trace) that
 * completed (no error, not blocked, didn't run out of steps). Several fetches of one routine in one
 * turn count once. Fetches with no completed turn around them after an hour are dropped.
 */
export async function settleRoutineUses(db: DB, now: Date): Promise<{ counted: number; dropped: number }> {
  const open = await db.select().from(routineUses).where(and(isNull(routineUses.settledAt), lte(routineUses.fetchedAt, now)));
  if (!open.length) return { counted: 0, dropped: 0 };
  const earliest = new Date(Math.min(...open.map((u) => u.fetchedAt.getTime())) - 2 * SETTLE_AFTER_MS);
  const turns = await db
    .select({ id: traces.id, createdAt: traces.createdAt, durationMs: traces.durationMs, error: traces.error, stopReason: traces.stopReason })
    .from(traces)
    .where(gte(traces.createdAt, earliest));
  const credited = new Set(
    (await db.select({ r: routineUses.routineId, t: routineUses.traceId }).from(routineUses).where(eq(routineUses.outcome, "counted"))).map((x) => `${x.r}:${x.t}`),
  );
  let counted = 0;
  let dropped = 0;
  for (const u of open) {
    const at = u.fetchedAt.getTime();
    const turn = turns.find((t) => t.createdAt.getTime() <= at && at <= t.createdAt.getTime() + t.durationMs + TRACE_SLACK_MS);
    if (!turn) {
      if (now.getTime() - at < SETTLE_AFTER_MS) continue; // the turn may still be running
      await db.update(routineUses).set({ outcome: "dropped", settledAt: now }).where(eq(routineUses.id, u.id));
      dropped++;
      continue;
    }
    const completed = !turn.error && !(turn.stopReason ?? "").startsWith("blocked") && turn.stopReason !== "tool_use" && turn.stopReason !== "refusal";
    const key = `${u.routineId}:${turn.id}`;
    if (!completed || credited.has(key)) {
      await db.update(routineUses).set({ outcome: "dropped", traceId: turn.id, settledAt: now }).where(eq(routineUses.id, u.id));
      dropped++;
      continue;
    }
    credited.add(key);
    await db.update(routineUses).set({ outcome: "counted", traceId: turn.id, settledAt: now }).where(eq(routineUses.id, u.id));
    const [r] = await db.select().from(routines).where(eq(routines.id, u.routineId));
    if (r) {
      await db
        .update(routines)
        .set({ timesUsed: r.timesUsed + 1, lastUsedAt: !r.lastUsedAt || r.lastUsedAt < u.fetchedAt ? u.fetchedAt : r.lastUsedAt })
        .where(eq(routines.id, r.id));
    }
    counted++;
  }
  return { counted, dropped };
}

// ---------- Detection (code only) ----------
export interface ChatTurn {
  traceId: string;
  at: Date;
  userMessageId: number;
  /** The user's own message for this turn (never tool output). */
  userText: string;
  /** Successful tool calls, in order. */
  tools: string[];
}

export interface RoutineCandidate {
  origin: "detected" | "asked";
  /** Tool names in the order they were used (most recent turn), consecutive repeats collapsed. */
  tools: string[];
  signature: string;
  turns: ChatTurn[];
  /** The user message that asked for it (origin asked) or the most recent one in the cluster. */
  quoteMessageId: number;
}

export const DETECTION = {
  windowDays: 30,
  minToolCalls: 3,
  minTurns: 2,
  /** Repeats must be spread out (a retry minutes later isn't a routine). */
  minSpanHours: 12,
  similarity: 0.75,
  /** For "remember how to do this": the turns before it that count as "this". */
  askedLookbackMs: 3 * 3_600_000,
  askedMaxTurns: 4,
} as const;

const ROUTINE_TOOL_SET = new Set<string>(ROUTINE_TOOLS);
const collapse = (tools: string[]) => tools.filter((t, i) => t !== tools[i - 1]);

/**
 * Pure: candidate routines from recent chat turns. `known` = signatures of every existing routine
 * (any status), so rejected or archived ones are never proposed again.
 */
export function findRoutineCandidates(turns: ChatTurn[], known: string[], now: Date): RoutineCandidate[] {
  const since = now.getTime() - DETECTION.windowDays * 86_400_000;
  const recent = turns
    .filter((t) => t.at.getTime() >= since && t.at.getTime() <= now.getTime())
    .map((t) => ({ ...t, tools: t.tools.filter((x) => !ROUTINE_TOOL_SET.has(x)) }))
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  const covered = (sig: string) => known.some((k) => jaccard(k.split(","), sig.split(",")) >= DETECTION.similarity);
  const out: RoutineCandidate[] = [];
  const take = (c: RoutineCandidate) => {
    if (c.tools.length < 2 || covered(c.signature) || out.some((o) => jaccard(o.signature.split(","), c.signature.split(",")) >= DETECTION.similarity)) return;
    out.push(c);
  };

  // 1. The user asked ("remember how to do this"): the turns just before it (and that turn), unless the
  //    agent already filed it with save_routine in that turn.
  for (const t of recent) {
    if (!ROUTINE_PHRASE.test(t.userText)) continue;
    const original = turns.find((x) => x.traceId === t.traceId);
    if (original?.tools.includes("save_routine")) continue;
    const window = recent
      .filter((x) => x.at.getTime() <= t.at.getTime() && t.at.getTime() - x.at.getTime() <= DETECTION.askedLookbackMs)
      .slice(-DETECTION.askedMaxTurns - 1);
    const tools = collapse(window.flatMap((x) => x.tools));
    take({ origin: "asked", tools, signature: toolSignature(tools), turns: window, quoteMessageId: t.userMessageId });
  }

  // 2. A repeated multi-step sequence: ≥2 similar turns (≥3 tool calls each) at least 12 h apart.
  const eligible = recent.filter((t) => t.tools.length >= DETECTION.minToolCalls && new Set(t.tools).size >= 2);
  const parent = eligible.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  for (let i = 0; i < eligible.length; i++) {
    for (let j = i + 1; j < eligible.length; j++) {
      if (jaccard(eligible[i]!.tools, eligible[j]!.tools) >= DETECTION.similarity) parent[find(j)] = find(i);
    }
  }
  const clusters = new Map<number, ChatTurn[]>();
  eligible.forEach((t, i) => clusters.set(find(i), [...(clusters.get(find(i)) ?? []), t]));
  for (const group of clusters.values()) {
    if (group.length < DETECTION.minTurns) continue;
    const span = group.at(-1)!.at.getTime() - group[0]!.at.getTime();
    if (span < DETECTION.minSpanHours * 3_600_000) continue;
    // The tools every turn in the cluster used, in the order of the latest turn.
    const common = group.map((g) => new Set(g.tools)).reduce((a, b) => new Set([...a].filter((x) => b.has(x))));
    const tools = collapse(group.at(-1)!.tools.filter((x) => common.has(x)));
    take({ origin: "detected", tools, signature: toolSignature(tools), turns: group.slice(-5), quoteMessageId: group.at(-1)!.userMessageId });
  }
  return out;
}

/**
 * Chat turns from traces since `since`: completed turns only, successful tool calls only, joined to
 * the user's own message text. Tool output is never read.
 */
export async function recentChatTurns(db: DB, since: Date): Promise<ChatTurn[]> {
  const rows = await db
    .select({
      id: traces.id,
      at: traces.createdAt,
      userMessageId: traces.userMessageId,
      tools: traces.tools,
      error: traces.error,
      stopReason: traces.stopReason,
      text: messages.content,
      role: messages.role,
    })
    .from(traces)
    .innerJoin(messages, eq(messages.id, traces.userMessageId))
    .where(and(gte(traces.createdAt, since), eq(traces.route, "chat")))
    .orderBy(asc(traces.createdAt));
  return rows
    .filter((r) => r.role === "user" && !r.error && !(r.stopReason ?? "").startsWith("blocked") && r.stopReason !== "tool_use")
    .map((r) => ({ traceId: r.id, at: r.at, userMessageId: Number(r.userMessageId), userText: r.text, tools: r.tools.filter((t) => t.ok).map((t) => t.name) }));
}

/** Signatures of every routine ever filed (any status). */
export async function knownRoutineSignatures(db: DB): Promise<string[]> {
  return (await db.select({ s: routines.signature }).from(routines)).map((r) => r.s).filter((s): s is string => Boolean(s));
}
