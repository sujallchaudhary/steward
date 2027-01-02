/**
 * Live updates: the server pushes "something changed" (and chat turn progress) over SSE; we refetch
 * what's on screen. Built to survive reverse proxies: a connection that opens but never delivers
 * `ready` (a buffering proxy) counts as a failure, retries back off, and after a few failures the app
 * falls back to light polling (and keeps trying SSE in the background). The header says which.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import type { TurnEvent } from "./api.ts";
import { applyTaskEventToCache, emitTaskEvent, onTaskEvent } from "./task-live.ts";
import { parseTaskEvent } from "./tasks.ts";

export type LiveStatus = "connecting" | "live" | "reconnecting" | "polling";

/** Failures in a row before the app switches to polling. */
export const FAILURES_BEFORE_POLLING = 3;
/** No `ready` within this long = the stream is being held back (e.g. nginx buffering). */
export const READY_TIMEOUT_MS = 10_000;
/** How often to refetch while polling. */
export const POLL_MS = 20_000;

/** Retry delay after `failures` failed attempts in a row: 1 s, 2 s, 4 s … capped at 60 s. */
export function nextRetryDelay(failures: number): number {
  return Math.min(60_000, 1000 * 2 ** Math.max(0, failures - 1));
}

/** What the header shows after `failures` failed attempts in a row (0 = connected). */
export function statusAfter(failures: number, everConnected: boolean): LiveStatus {
  if (failures === 0) return "live";
  if (failures >= FAILURES_BEFORE_POLLING) return "polling";
  return everConnected ? "reconnecting" : "connecting";
}

// ---- tiny stores: the status, and turn events for whoever is showing a chat ----
let status: LiveStatus = "connecting";
const statusListeners = new Set<() => void>();
function setStatus(s: LiveStatus) {
  if (s === status) return;
  status = s;
  for (const fn of statusListeners) fn();
}
export function useLiveStatus(): LiveStatus {
  return useSyncExternalStore(
    (fn) => (statusListeners.add(fn), () => statusListeners.delete(fn)),
    () => status,
  );
}

const turnListeners = new Set<(e: TurnEvent) => void>();
/** Chat turn progress (SSE `event: turn`). Returns an unsubscribe. */
export function onTurnEvent(fn: (e: TurnEvent) => void): () => void {
  turnListeners.add(fn);
  return () => turnListeners.delete(fn);
}

/** Opens the one EventSource for the app (Layout). Returns the status for the header. */
export function useLiveUpdates(): LiveStatus {
  const qc = useQueryClient();
  useEffect(() => {
    const refetch = () => void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "session" && q.queryKey[0] !== "settings" });
    let es: EventSource | null = null;
    let failures = 0;
    let everConnected = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const offTasks = onTaskEvent((ev) => applyTaskEventToCache(qc, ev)); // background-task steps (lib/task-live.ts)

    const stopPolling = () => {
      if (poll) clearInterval(poll);
      poll = undefined;
    };
    const fail = () => {
      if (closed) return;
      clearTimeout(readyTimer);
      es?.close();
      es = null;
      failures += 1;
      setStatus(statusAfter(failures, everConnected));
      if (failures >= FAILURES_BEFORE_POLLING && !poll) {
        refetch();
        poll = setInterval(refetch, POLL_MS);
      }
      clearTimeout(retry);
      retry = setTimeout(open, nextRetryDelay(failures));
    };
    const open = () => {
      if (closed) return;
      es = new EventSource("/api/events");
      readyTimer = setTimeout(fail, READY_TIMEOUT_MS);
      es.addEventListener("ready", () => {
        clearTimeout(readyTimer);
        const caughtUp = failures > 0;
        failures = 0;
        everConnected = true;
        stopPolling();
        setStatus("live");
        if (caughtUp) refetch(); // anything that changed while we were away
      });
      es.addEventListener("change", refetch);
      es.addEventListener("turn", (m) => {
        try {
          const e = JSON.parse((m as MessageEvent<string>).data) as TurnEvent;
          for (const fn of turnListeners) fn(e);
        } catch {
          /* a malformed event is ignored; the chat polls its turn as a fallback */
        }
      });
      es.addEventListener("task", (m) => {
        const ev = parseTaskEvent((m as MessageEvent<string>).data);
        if (ev) emitTaskEvent(ev);
      });
      // EventSource retries some errors by itself; we take over so backoff and polling stay in our hands.
      es.onerror = fail;
    };
    // Back on the tab while not live: try again now instead of waiting out the backoff.
    const onVisible = () => {
      if (document.visibilityState !== "visible" || status === "live" || closed) return;
      clearTimeout(retry);
      clearTimeout(readyTimer);
      es?.close();
      open();
    };
    document.addEventListener("visibilitychange", onVisible);
    open();
    return () => {
      closed = true;
      offTasks();
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(retry);
      clearTimeout(readyTimer);
      stopPolling();
      es?.close();
    };
  }, [qc]);
  return useLiveStatus();
}
