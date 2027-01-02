/**
 * A dashboard chat turn as the page sees it. POST /api/chat starts the turn and returns at once; the
 * server runs it and reports progress over SSE (`event: turn`, see live.ts). This file holds the pure
 * pieces (event reducer, labels, timings) and `useChatTurn`, which sends, follows the turn (SSE, with
 * polling as the fallback when SSE is down or quiet), picks a running turn back up after a reload,
 * and gives up with a clear message rather than spinning forever.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type ChatStart, type TurnEvent, type TurnSnapshot, type TurnStatus, type TurnStep, api } from "./api.ts";
import { onTurnEvent, useLiveStatus } from "./live.ts";

export interface LiveTurn {
  id: string;
  status: TurnStatus;
  steps: TurnStep[];
  thinking: string;
  text: string;
  reply: string | null;
  error: string | null;
  /** Local clock (ms) of the last sign of progress: the "no progress for a while" check. */
  lastProgressAt: number;
  /** Local clock (ms) when the turn started here. */
  startedAt: number;
}

/** No progress for this long: say so (the turn may still finish). */
export const SLOW_AFTER_MS = 90_000;
/** No progress for this long: stop waiting and say what happened. */
export const GIVE_UP_AFTER_MS = 10 * 60_000;

export function fromSnapshot(s: TurnSnapshot, now: number): LiveTurn {
  return { id: s.id, status: s.status, steps: s.steps, thinking: s.thinking, text: s.text, reply: s.reply, error: s.error, lastProgressAt: now, startedAt: now };
}

/** A fresh snapshot (poll, resync) onto what we have: progress only counts when something changed. */
export function mergeSnapshot(t: LiveTurn | null, s: TurnSnapshot, now: number): LiveTurn {
  if (!t || t.id !== s.id) return fromSnapshot(s, now);
  const changed = t.status !== s.status || t.steps.length !== s.steps.length || t.steps.some((x, i) => x.status !== s.steps[i]?.status) || s.text.length > t.text.length || s.thinking.length > t.thinking.length;
  const running = s.status === "running";
  return {
    ...t,
    status: s.status,
    steps: s.steps,
    // The server clears the live text when the turn ends; keep ours until the stored reply shows.
    thinking: running ? s.thinking : t.thinking,
    text: running ? s.text : t.text,
    reply: s.reply,
    error: s.error,
    lastProgressAt: changed ? now : t.lastProgressAt,
  };
}

/**
 * Apply one SSE turn event. `resync` = we missed something (a gap in the text, or a turn we hadn't
 * seen): fetch the turn's snapshot. Events for other turns are ignored while ours is running.
 */
export function applyTurnEvent(t: LiveTurn | null, e: TurnEvent, now: number): { turn: LiveTurn | null; resync: boolean } {
  const ours = t?.id === e.turnId;
  if (!ours) {
    if (t && t.status === "running") return { turn: t, resync: false };
    // Another tab (or a turn started before this page loaded): follow it.
    const fresh: LiveTurn = { id: e.turnId, status: "running", steps: [], thinking: "", text: "", reply: null, error: null, lastProgressAt: now, startedAt: now };
    if (e.kind === "start") return { turn: fresh, resync: false };
    if (e.kind === "done" || e.kind === "error") return { turn: t, resync: false }; // finished before we saw it
    return { turn: fresh, resync: true };
  }
  const cur = t!;
  const next: LiveTurn = { ...cur, lastProgressAt: now };
  switch (e.kind) {
    case "start":
      return { turn: next, resync: false };
    case "step": {
      const i = cur.steps.findIndex((s) => s.id === e.step.id);
      next.steps = i >= 0 ? cur.steps.map((s, j) => (j === i ? e.step : s)) : [...cur.steps, e.step];
      return { turn: next, resync: false };
    }
    case "thinking":
    case "text": {
      const have = cur[e.kind];
      if (e.at === have.length) next[e.kind] = have + e.delta;
      else if (e.at + e.delta.length <= have.length) return { turn: cur, resync: false }; // already have it
      else return { turn: cur, resync: true }; // a gap: ask for the whole thing
      return { turn: next, resync: false };
    }
    case "done":
      return { turn: { ...next, status: e.status, reply: e.reply, steps: settleSteps(cur.steps) }, resync: false };
    case "error":
      return { turn: { ...next, status: "error", error: e.error || "Something went wrong.", steps: settleSteps(cur.steps) }, resync: false };
  }
}

/** A step still "running" when its turn ended didn't finish. */
const settleSteps = (steps: TurnStep[]) => steps.map((s) => (s.status === "running" ? { ...s, status: "error" as const } : s));

/** "0.4 s", "12 s", "1 m 5 s". */
export function formatMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 10_000) return `${(Math.max(ms, 0) / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} m ${s % 60} s`;
}

/** One line for where the turn is: the running step, else thinking/writing. */
export function turnHeadline(t: LiveTurn): string {
  if (t.status === "stopped") return "Stopped";
  if (t.status === "error") return "Couldn't finish";
  if (t.status === "done") return "Done";
  const running = [...t.steps].reverse().find((s) => s.status === "running");
  if (running) return `${running.label}…`;
  if (t.text) return "Writing…";
  if (t.thinking) return "Thinking…";
  return t.steps.length ? "Working on it…" : "Thinking…";
}

/** "3 steps · 1.2 s" for a folded step list. */
export function stepsSummary(steps: Array<{ ms?: number }>): string {
  const total = steps.reduce((a, s) => a + (s.ms ?? 0), 0);
  return `${steps.length} step${steps.length === 1 ? "" : "s"}${total ? ` · ${formatMs(total)}` : ""}`;
}

export interface ChatTurnApi {
  turn: LiveTurn | null;
  /** True from pressing send until the turn (or instant reply) is known. */
  sending: boolean;
  /** The turn is running and we haven't heard from it for a while. */
  slow: boolean;
  send: (body: { text: string; images?: unknown[] }) => Promise<ChatStart | null>;
  stop: () => void;
  dismiss: () => void;
}

/** Send dashboard messages and follow their turns. */
export function useChatTurn(): ChatTurnApi {
  const qc = useQueryClient();
  const live = useLiveStatus();
  const [turn, setTurn] = useState<LiveTurn | null>(null);
  const [sending, setSending] = useState(false);
  const [clock, setClock] = useState(() => Date.now());
  const turnRef = useRef<LiveTurn | null>(null);
  turnRef.current = turn;

  const update = useCallback((fn: (t: LiveTurn | null) => LiveTurn | null) => {
    setTurn((prev) => {
      const next = fn(prev);
      turnRef.current = next;
      return next;
    });
  }, []);

  const resync = useCallback(
    async (id: string) => {
      try {
        const s = await api.get<TurnSnapshot>(`/api/chat/turns/${id}`);
        update((t) => (t && t.id !== id && t.status === "running" ? t : mergeSnapshot(t, s, Date.now())));
      } catch (err) {
        // The server no longer knows the turn (it restarted, or the turn finished long ago).
        if (err instanceof ApiError && err.status === 404)
          update((t) =>
            t?.id === id && t.status === "running"
              ? { ...t, status: "error", error: "Lost track of this reply (the server may have restarted). Check the conversation, or send it again." }
              : t,
          );
      }
    },
    [update],
  );

  // Pick a running turn back up after a reload.
  useEffect(() => {
    void api
      .get<{ turn: TurnSnapshot | null }>("/api/chat/turns/current")
      .then((r) => r.turn && update((t) => t ?? fromSnapshot(r.turn!, Date.now())))
      .catch(() => undefined);
  }, [update]);

  // SSE progress.
  useEffect(
    () =>
      onTurnEvent((e) => {
        let again = false;
        update((t) => {
          const r = applyTurnEvent(t, e, Date.now());
          again = r.resync;
          return r.turn;
        });
        if (again) void resync(e.turnId);
      }),
    [update, resync],
  );

  const running = turn?.status === "running";
  // Poll as the fallback: often when SSE is down, now and then when it's up (in case events are held back).
  useEffect(() => {
    if (!running || !turn) return;
    const id = turn.id;
    const every = live === "live" ? 10_000 : 2_000;
    const timer = setInterval(() => void resync(id), every);
    return () => clearInterval(timer);
  }, [running, turn?.id, live, resync]);

  // A clock for the "slow" / give-up checks.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setClock(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [running]);
  useEffect(() => {
    if (running && turn && clock - turn.lastProgressAt > GIVE_UP_AFTER_MS)
      update((t) =>
        t && t.status === "running"
          ? { ...t, status: "error", error: "No progress for 10 minutes, so I stopped waiting. If the reply finishes it will still appear in the conversation." }
          : t,
      );
  }, [clock, running, turn, update]);

  // When a turn ends, refetch everything (the agent may have changed tasks, plans, memories…). A
  // finished turn's bubble stays until the stored reply shows up in the list, then goes.
  const finishedId = turn && turn.status !== "running" ? turn.id : null;
  const finishedStatus = turn?.status;
  useEffect(() => {
    if (!finishedId) return;
    let cancelled = false;
    void qc.invalidateQueries().then(() => {
      if (!cancelled && finishedStatus !== "error") update((t) => (t?.id === finishedId ? null : t));
    });
    return () => {
      cancelled = true;
    };
  }, [finishedId, finishedStatus, qc, update]);

  const send = useCallback(
    async (body: { text: string; images?: unknown[] }) => {
      setSending(true);
      try {
        const r = await api.post<ChatStart>("/api/chat", body);
        if ("turnId" in r) update(() => fromSnapshot(r.turn, Date.now()));
        else await qc.invalidateQueries();
        return r;
      } catch (err) {
        // Already working on one: follow it instead.
        if (err instanceof ApiError && err.status === 409 && typeof err.data.turnId === "string") void resync(err.data.turnId);
        throw err;
      } finally {
        setSending(false);
      }
    },
    [qc, update, resync],
  );

  const stop = useCallback(() => {
    const t = turnRef.current;
    if (t?.status === "running") void api.post(`/api/chat/turns/${t.id}/stop`).catch(() => undefined);
  }, []);

  const dismiss = useCallback(() => update((t) => (t && t.status !== "running" ? null : t)), [update]);

  return { turn, sending, slow: Boolean(running && turn && clock - turn.lastProgressAt > SLOW_AFTER_MS), send, stop, dismiss };
}

// ---- The message you just sent, shown until the server has stored it ----

export interface PendingSend {
  text: string;
  photos: number;
  /** When it was sent (ms). */
  at: number;
}

/**
 * True once the stored conversation holds the message that was just sent: a user message created at
 * or after the send (clock skew allowed) whose text contains what was typed. Photos-only sends match
 * any user message from that moment.
 */
export function pendingArrived(history: ReadonlyArray<{ role: string; content: string; createdAt: string }>, p: PendingSend, skewMs = 60_000): boolean {
  const text = p.text.trim();
  return history.some((m) => m.role === "user" && Date.parse(m.createdAt) >= p.at - skewMs && (text === "" || m.content.includes(text)));
}

/**
 * Keeps the sent message on screen while its turn runs. `POST /api/chat` returns at once and the
 * server stores the message a moment later, so the placeholder stays until the stored copy appears
 * (or the turn ends) instead of vanishing until the reply is done; a couple of short refetches pick the
 * stored copy up without waiting for the turn to finish.
 */
export function usePendingSend(history: ReadonlyArray<{ role: string; content: string; createdAt: string }>, turn: { status: TurnStatus } | null) {
  const qc = useQueryClient();
  const [pending, setPending] = useState<PendingSend | null>(null);
  const started = useRef(false);
  useEffect(() => {
    if (!pending) return;
    if (turn?.status === "running") started.current = true;
    const turnOver = started.current && turn !== null && turn.status !== "running";
    if (pendingArrived(history, pending) || turnOver) {
      setPending(null);
      started.current = false;
    }
  }, [history, turn, pending]);
  useEffect(() => {
    if (!pending) return;
    const timers = [1_200, 3_500, 8_000].map((ms) => setTimeout(() => void qc.invalidateQueries({ queryKey: ["messages"] }), ms));
    return () => timers.forEach(clearTimeout);
  }, [pending, qc]);
  const begin = useCallback((text: string, photos = 0) => {
    started.current = false;
    setPending({ text, photos, at: Date.now() });
  }, []);
  const clear = useCallback(() => {
    started.current = false;
    setPending(null);
  }, []);
  return { pending, begin, clear };
}
