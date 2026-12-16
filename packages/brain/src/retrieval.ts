/**
 * Automatic retrieval before answering: code only, no model call.
 *
 * Per chat turn (not for slash commands or messages under 4 words) the existing searches run in
 * parallel: notes, past conversation and conversation summaries (Postgres full-text, OR over the
 * message's content words) plus semantic search when an embedder is configured. The lists are fused
 * with reciprocal rank fusion and a small recency term; the top few snippets (≈600 tokens at most)
 * ride along in the state snapshot, wrapped as untrusted (they hold stored text that may have come
 * from outside). Messages already in the replayed history and summaries already in the snapshot
 * are left out.
 */
import {
  type DB,
  formatLocalShort,
  latestCheckpoint,
  recentDaySummaries,
  searchConversation,
  searchNotes,
  searchSummaries,
  shortId,
  untrusted,
} from "@steward/core";
import type { ToolContext } from "./tools.ts";

export interface Candidate {
  /** Identity across lists, e.g. "note:<uuid>", "message:123". */
  key: string;
  label: string;
  text: string;
  createdAt: Date;
}

export interface FuseOptions {
  now: Date;
  /** RRF constant: small lists, so a small k keeps rank differences meaningful. */
  k?: number;
  /** Weight of the recency term (a fresh item gets the full weight, halving every `halfLifeDays`). */
  recencyWeight?: number;
  halfLifeDays?: number;
}

/** Reciprocal rank fusion of ranked lists (best first) plus a recency term. Highest score first. */
export function rrfFuse(lists: Candidate[][], opts: FuseOptions): Array<Candidate & { score: number }> {
  const k = opts.k ?? 10;
  const weight = opts.recencyWeight ?? 0.02;
  const halfLife = opts.halfLifeDays ?? 30;
  const merged = new Map<string, Candidate & { score: number }>();
  for (const list of lists) {
    list.forEach((c, rank) => {
      const prev = merged.get(c.key);
      const add = 1 / (k + rank + 1);
      if (prev) prev.score += add;
      else merged.set(c.key, { ...c, score: add });
    });
  }
  for (const c of merged.values()) {
    const ageDays = Math.max(0, (opts.now.getTime() - c.createdAt.getTime()) / 86_400_000);
    c.score += weight * 0.5 ** (ageDays / halfLife);
  }
  return [...merged.values()].sort((a, b) => b.score - a.score || b.createdAt.getTime() - a.createdAt.getTime());
}

const STOP = new Set(
  "the and for are but not you your yours with this that these those have has had was were will would could should can about what when where which who whom why how did does doing done from into onto over under again just also than then them they their there here its it's i'm i've i'd lets let's want need like make please thanks thank okay yeah some any all more most much many very really still even only our ours out get got going gonna tell know think".split(
    " ",
  ),
);

/** True when a turn should get automatic retrieval: not a slash command, at least 4 words. */
export function shouldAutoRecall(text: string): boolean {
  const t = text.trim();
  return !t.startsWith("/") && t.split(/\s+/).filter(Boolean).length >= 4;
}

/** The message's content words as an OR query (websearch syntax), at most 10 words. */
export function keywordQuery(text: string): string {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 3 && !STOP.has(w));
  return [...new Set(words)].slice(0, 10).join(" or ");
}

export interface AutoRecallDeps {
  db: DB;
  now: Date;
  tz: string;
  semantic?: ToolContext["semantic"];
  /** Messages with this id or later are already in the replayed history. */
  replayedFromId?: number;
  maxSnippets?: number;
  /** ≈ 4 chars per token: 2,400 chars ≈ 600 tokens. */
  maxChars?: number;
  semanticTimeoutMs?: number;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => fallback), new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)))]).finally(() =>
    clearTimeout(timer),
  );
}

/** The retrieved block for the snapshot, or "" when skipped or nothing matched. */
export async function autoRecall(deps: AutoRecallDeps, userText: string): Promise<string> {
  if (!shouldAutoRecall(userText)) return "";
  const q = keywordQuery(userText);
  if (!q && !deps.semantic) return "";
  const { db, tz } = deps;
  const replayed = (id: number) => deps.replayedFromId !== undefined && id >= deps.replayedFromId;

  const [notes, convo, summaries, meaning, checkpoint, days] = await Promise.all([
    q ? searchNotes(db, q, { limit: 6 }) : [],
    q ? searchConversation(db, q, { limit: 10 }) : [],
    q ? searchSummaries(db, q, { limit: 4 }) : [],
    deps.semantic ? withTimeout(deps.semantic.search(userText), deps.semanticTimeoutMs ?? 1_500, []) : [],
    latestCheckpoint(db),
    recentDaySummaries(db, 3),
  ]);
  const inSnapshot = new Set([checkpoint?.id, ...days.map((d) => d.id)].filter((x): x is number => x !== undefined));

  const lists: Candidate[][] = [
    notes.map(({ note }) => ({
      key: `note:${note.id}`,
      label: `${note.kind} ${shortId(note.id)}`,
      text: `${note.title}${note.body ? `: ${note.body}` : ""}${note.rationale ? ` | why: ${note.rationale}` : ""}`,
      createdAt: note.createdAt,
    })),
    convo
      .filter((m) => !replayed(m.id))
      .map((m) => ({ key: `message:${m.id}`, label: `chat #${m.id} (${m.role})`, text: m.snippet, createdAt: m.createdAt })),
    summaries
      .filter((s) => !inSnapshot.has(s.id))
      .map((s) => ({ key: `summary:${s.id}`, label: s.kind === "day" ? `day summary ${s.day}` : `checkpoint #${s.fromMessageId}–#${s.toMessageId}`, text: s.snippet, createdAt: s.createdAt })),
    meaning
      .filter((h) => !(h.kind === "message" && replayed(Number(h.refId))))
      .map((h) => ({
        key: `${h.kind}:${h.refId}`,
        label: h.kind === "message" ? `chat #${h.refId} (user)` : h.kind === "note" ? `note ${h.refId.slice(0, 8)}` : `learning ${h.refId.slice(0, 8)}`,
        text: `${h.title}${h.text ? `: ${h.text}` : ""}`,
        createdAt: h.createdAt,
      })),
  ];

  const fused = rrfFuse(lists, { now: deps.now });
  const maxChars = deps.maxChars ?? 2_400;
  const rows: string[] = [];
  let used = 0;
  for (const c of fused.slice(0, deps.maxSnippets ?? 5)) {
    const row = `• ${c.label} [${formatLocalShort(c.createdAt, tz)}]: ${clip(oneLine(c.text), 420)}`;
    if (used + row.length > maxChars) break;
    rows.push(row);
    used += row.length;
  }
  if (!rows.length) return "";
  return `Possibly relevant from earlier (retrieved automatically by keyword/meaning; may be stale or off-topic, use recall or read_conversation for more):\n${untrusted("retrieved memory", rows.join("\n"))}`;
}
