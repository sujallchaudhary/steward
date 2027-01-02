/**
 * Dashboard chat turns that don't depend on one long HTTP request. `POST /api/chat` starts a turn
 * and returns its id at once; the turn runs here, in the server, and its reply is saved to the
 * conversation by the agent as always. Progress goes out over SSE (`event: turn`) and can be polled
 * (`GET /api/chat/turns/:id`), so a reverse proxy's read timeout (nginx 60 s, Cloudflare 100 s) can
 * no longer leave the page waiting forever.
 *
 * In memory only, single user: one running dashboard turn at a time; finished turns are kept
 * briefly (`keepMs`) so a reloaded page or a poll can still read the outcome. The thinking summary
 * and the streamed text live here only while the turn runs (display only, never stored or replayed);
 * step entries carry a label and a duration, never tool arguments or output.
 */
import { randomUUID } from "node:crypto";
import type { ChatImage, StepStatus, TurnProgress } from "@steward/brain";
import { STOPPED_TEXT } from "@steward/brain";

export interface TurnStep {
  id: string;
  tool: string;
  label: string;
  status: StepStatus;
  ms?: number;
}

export type TurnStatus = "running" | "done" | "error" | "stopped";

export interface TurnSnapshot {
  id: string;
  status: TurnStatus;
  startedAt: string;
  finishedAt: string | null;
  /** When progress last arrived (the page's "no progress for a long time" check). */
  updatedAt: string;
  steps: TurnStep[];
  /** The thinking summary and reply text so far: only while running (the stored reply replaces them). */
  thinking: string;
  text: string;
  reply: string | null;
  error: string | null;
}

/** SSE payloads (`event: turn`). Deltas carry `at`, the length before them, so a client can spot a gap and refetch. */
export type TurnEvent =
  | { turnId: string; kind: "start"; startedAt: string }
  | { turnId: string; kind: "step"; step: TurnStep }
  | { turnId: string; kind: "thinking" | "text"; delta: string; at: number }
  | { turnId: string; kind: "done"; status: "done" | "stopped"; reply: string }
  | { turnId: string; kind: "error"; error: string };

export class TurnBusyError extends Error {
  constructor(public turnId: string) {
    super("Still working on your last message. Wait for it to finish, or stop it first.");
  }
}

export type TurnRunner = (text: string, images: ChatImage[] | undefined, live: { onProgress: (e: TurnProgress) => void; signal: AbortSignal }) => Promise<string>;

export interface ChatTurnsOptions {
  run: TurnRunner;
  emit: (e: TurnEvent) => void;
  now?: () => number;
  /** How long a finished turn stays readable. Default 10 min. */
  keepMs?: number;
  /** Text/thinking deltas are batched this long before they go out. Default 100 ms. */
  throttleMs?: number;
  onError?: (err: unknown) => void;
}

interface Turn {
  snap: TurnSnapshot;
  controller: AbortController;
  pending: { thinking: string; text: string };
  timer?: ReturnType<typeof setTimeout>;
  settled: Promise<TurnSnapshot>;
}

const MAX_LIVE_CHARS = 200_000; // a runaway stream can't grow the registry without bound

export class ChatTurns {
  private turns = new Map<string, Turn>();
  private readonly now: () => number;
  private readonly keepMs: number;
  private readonly throttleMs: number;

  constructor(private opts: ChatTurnsOptions) {
    this.now = opts.now ?? Date.now;
    this.keepMs = opts.keepMs ?? 10 * 60_000;
    this.throttleMs = opts.throttleMs ?? 100;
  }

  /** Start a turn. Throws `TurnBusyError` while another dashboard turn is running. */
  start(text: string, images?: ChatImage[]): TurnSnapshot {
    this.prune();
    const running = this.running();
    if (running) throw new TurnBusyError(running.snap.id);
    const at = new Date(this.now()).toISOString();
    const snap: TurnSnapshot = { id: randomUUID(), status: "running", startedAt: at, finishedAt: null, updatedAt: at, steps: [], thinking: "", text: "", reply: null, error: null };
    const controller = new AbortController();
    const turn = { snap, controller, pending: { thinking: "", text: "" } } as Turn;
    this.turns.set(snap.id, turn);
    this.opts.emit({ turnId: snap.id, kind: "start", startedAt: at });
    turn.settled = this.opts
      .run(text, images, { onProgress: (e) => this.progress(turn, e), signal: controller.signal })
      .then(
        (reply) => {
          const stopped = controller.signal.aborted && reply === STOPPED_TEXT;
          this.finish(turn, stopped ? "stopped" : "done", { reply });
        },
        (err: unknown) => {
          this.opts.onError?.(err);
          this.finish(turn, "error", { error: err instanceof Error && err.message ? err.message : "Something went wrong." });
        },
      )
      .then(() => this.copy(turn));
    return this.copy(turn);
  }

  get(id: string): TurnSnapshot | null {
    this.prune();
    const t = this.turns.get(id);
    return t ? this.copy(t) : null;
  }

  /** The running dashboard turn, if any (a reloaded page picks it back up). */
  current(): TurnSnapshot | null {
    const t = this.running();
    return t ? this.copy(t) : null;
  }

  /** Ask a running turn to stop. What already ran stays done. */
  stop(id: string): boolean {
    const t = this.turns.get(id);
    if (!t || t.snap.status !== "running") return false;
    t.controller.abort();
    return true;
  }

  /** Resolves when the turn has finished (tests, and callers that want to wait). */
  settled(id: string): Promise<TurnSnapshot> | null {
    return this.turns.get(id)?.settled ?? null;
  }

  private running(): Turn | undefined {
    for (const t of this.turns.values()) if (t.snap.status === "running") return t;
    return undefined;
  }

  private copy(t: Turn): TurnSnapshot {
    return { ...t.snap, steps: t.snap.steps.map((s) => ({ ...s })) };
  }

  private touch(t: Turn) {
    t.snap.updatedAt = new Date(this.now()).toISOString();
  }

  private progress(t: Turn, e: TurnProgress) {
    if (t.snap.status !== "running") return;
    this.touch(t);
    if (e.kind === "step") {
      this.flush(t); // keep text before the step it led to
      const step: TurnStep = { id: e.id, tool: e.tool, label: e.label, status: e.status, ...(e.ms !== undefined && { ms: e.ms }) };
      const i = t.snap.steps.findIndex((s) => s.id === e.id);
      if (i >= 0) t.snap.steps[i] = step;
      else t.snap.steps.push(step);
      this.opts.emit({ turnId: t.snap.id, kind: "step", step: { ...step } });
      return;
    }
    if (t.snap[e.kind].length + t.pending[e.kind].length + e.delta.length > MAX_LIVE_CHARS) return;
    t.pending[e.kind] += e.delta;
    t.timer ??= setTimeout(() => this.flush(t), this.throttleMs);
  }

  private flush(t: Turn) {
    if (t.timer) clearTimeout(t.timer);
    t.timer = undefined;
    for (const kind of ["thinking", "text"] as const) {
      const delta = t.pending[kind];
      if (!delta) continue;
      const at = t.snap[kind].length;
      t.snap[kind] += delta;
      t.pending[kind] = "";
      this.opts.emit({ turnId: t.snap.id, kind, delta, at });
    }
  }

  private finish(t: Turn, status: Exclude<TurnStatus, "running">, r: { reply?: string; error?: string }) {
    this.flush(t);
    const at = new Date(this.now()).toISOString();
    Object.assign(t.snap, { status, finishedAt: at, updatedAt: at, reply: r.reply ?? null, error: r.error ?? null, thinking: "", text: "" });
    // A step still "running" when the turn ended (a stop mid-call) shows as unfinished, not spinning forever.
    for (const s of t.snap.steps) if (s.status === "running") s.status = "error";
    this.opts.emit(status === "error" ? { turnId: t.snap.id, kind: "error", error: r.error ?? "" } : { turnId: t.snap.id, kind: "done", status, reply: r.reply ?? "" });
  }

  private prune() {
    const cutoff = this.now() - this.keepMs;
    for (const [id, t] of this.turns) if (t.snap.finishedAt && Date.parse(t.snap.finishedAt) < cutoff) this.turns.delete(id);
  }
}
