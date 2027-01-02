/** react-query hooks for background tasks and schedules (live patches come from lib/task-live.ts). */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { type AgentTask, type SettingsResponse, api, tasksApi } from "../../lib/api.ts";
import { TASK_KEYS } from "../../lib/task-live.ts";

export function useOpenTasks() {
  return useQuery({
    queryKey: TASK_KEYS.open,
    queryFn: () => tasksApi.list("open"),
    select: (d) => d.tasks ?? [],
    // SSE keeps it current; a slow poll covers a dropped connection while something runs.
    refetchInterval: (q) => (q.state.data?.tasks?.length ? 30_000 : false),
    retry: false,
  });
}

export function useFinishedTasks(enabled = true) {
  return useQuery({ queryKey: TASK_KEYS.finished, queryFn: () => tasksApi.list("finished", 50), select: (d) => d.tasks ?? [], enabled, retry: false });
}

export function useSchedules() {
  return useQuery({ queryKey: TASK_KEYS.schedules, queryFn: tasksApi.schedules, select: (d) => d.schedules ?? [], retry: false });
}

export function useScheduleDetail(id: string | null) {
  return useQuery({ queryKey: TASK_KEYS.schedule(id ?? ""), queryFn: () => tasksApi.schedule(id!), enabled: Boolean(id), retry: false });
}

/** The owner's timezone (Settings → General), falling back to the browser's. */
export function useOwnerTz(): string {
  const { data } = useQuery({ queryKey: ["settings"], queryFn: () => api.get<SettingsResponse>("/api/settings"), staleTime: 60_000 });
  return data?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function useStopTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (t: AgentTask) => tasksApi.stop(t.id),
    onSuccess: (t) => {
      toast(`Stopped “${t.title}”`);
      void qc.invalidateQueries({ queryKey: ["agent-tasks"] });
      if (t.scheduleId) void qc.invalidateQueries({ queryKey: TASK_KEYS.schedules });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });
}
