/**
 * Live background-task updates. The server's SSE `task` event (see useLiveUpdates in live.ts) and the
 * dev mock both publish here; the cached task lists are patched in place so steps and the "now" line
 * move without a refetch. A status change also refetches the schedules (next run, last result).
 *
 * Query keys: ["agent-tasks", "open" | "finished"] and ["schedules"] / ["schedules", id]. Not
 * ["tasks"]: the to-do list already uses that prefix.
 */
import type { QueryClient } from "@tanstack/react-query";
import type { AgentTask, ScheduleDetail, TaskEvent } from "./api.ts";
import { reduceTaskList } from "./tasks.ts";

export const TASK_KEYS = {
  open: ["agent-tasks", "open"] as const,
  finished: ["agent-tasks", "finished"] as const,
  schedules: ["schedules"] as const,
  schedule: (id: string) => ["schedules", id] as const,
};

type Listener = (ev: TaskEvent) => void;
const listeners = new Set<Listener>();
export function onTaskEvent(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function emitTaskEvent(ev: TaskEvent): void {
  for (const fn of listeners) fn(ev);
}

/** Patch the react-query cache with one event. */
export function applyTaskEventToCache(qc: QueryClient, ev: TaskEvent): void {
  let refetchOpen = false;
  qc.setQueryData<{ tasks: AgentTask[] }>(TASK_KEYS.open, (old) => {
    if (!old) return old;
    const next = reduceTaskList(old.tasks, ev, "open");
    if (!next) {
      refetchOpen = true;
      return old;
    }
    return { tasks: next };
  });
  qc.setQueryData<{ tasks: AgentTask[] }>(TASK_KEYS.finished, (old) => (old ? { tasks: reduceTaskList(old.tasks, ev, "finished") ?? old.tasks } : old));
  const scheduleId = ev.task?.scheduleId;
  for (const [key, data] of qc.getQueriesData<ScheduleDetail>({ queryKey: TASK_KEYS.schedules })) {
    if (key.length !== 2 || !data?.runs) continue;
    const runs = reduceTaskList(data.runs, ev, { scheduleId: data.id });
    if (runs && runs !== data.runs) qc.setQueryData<ScheduleDetail>(key, { ...data, runs });
  }
  if (refetchOpen) void qc.invalidateQueries({ queryKey: TASK_KEYS.open });
  if (ev.kind === "status") {
    void qc.invalidateQueries({ queryKey: TASK_KEYS.finished });
    if (scheduleId) void qc.invalidateQueries({ queryKey: TASK_KEYS.schedules, exact: true });
  }
}
