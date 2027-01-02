/**
 * Background tasks & schedules (nod-style): open task cards with live steps, the schedules with
 * their timing / next runs / cost, starter ideas, and finished tasks. Live updates arrive through
 * the SSE `task` event (lib/task-live.ts); the server also emits bus "tasks".
 */
import { Bot, CalendarClock, ChevronRight, CircleCheck, CircleX, Plus, Square } from "lucide-react";
import { useMemo, useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useFinishedTasks, useOpenTasks, useOwnerTz, useSchedules } from "../components/background/queries.ts";
import { ScheduleDialog } from "../components/background/ScheduleDialog.tsx";
import { ScheduleIdeas, ScheduleList, ScheduleSheet } from "../components/background/Schedules.tsx";
import { TaskCard } from "../components/background/TaskCard.tsx";
import { Button, Card, CardTitle, Empty, ErrorNote, PageHeader, Spinner, cn } from "../components/ui.tsx";
import type { AgentSchedule, AgentTask } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { costText, durationText, taskDurationMs } from "../lib/tasks.ts";

/** A failure this recent stays up top as a card so it gets seen. */
const RECENT_FAILURE_MS = 12 * 60 * 60_000;
/** Ideas show while there are only a few schedules. */
const IDEAS_UNDER = 3;

function FinishedRow({ t }: { t: AgentTask }) {
  const [open, setOpen] = useState(false);
  const dur = taskDurationMs(t);
  const text = t.status === "done" ? (t.quiet ? "Nothing to report." : t.result) : t.error;
  const Icon = t.status === "done" ? CircleCheck : t.status === "failed" ? CircleX : Square;
  return (
    <li className="py-2.5 first:pt-0 last:pb-0">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full items-start gap-2.5 text-left" aria-expanded={open}>
        <Icon className={cn("mt-0.5 size-4 shrink-0", t.status === "done" ? "text-success" : t.status === "failed" ? "text-danger" : "text-muted-foreground")} aria-label={t.status} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{t.title}</p>
          {text && <p className={cn("text-xs text-muted-foreground", !open && "line-clamp-2", t.status === "failed" && "text-danger/90")}>{text}</p>}
        </div>
        <span className="tabular shrink-0 pt-0.5 text-right font-mono text-[11px] text-muted-foreground">
          {t.finishedAt ? relative(t.finishedAt) : ""}
          <br />
          {dur !== null && `${durationText(dur)} · `}
          {costText(t.costUsd)}
        </span>
      </button>
    </li>
  );
}

export function Background() {
  const tz = useOwnerTz();
  const open = useOpenTasks();
  const schedules = useSchedules();
  const [finishedOpen, setFinishedOpen] = useState(false);
  // Fetched up front: recent failures are shown as cards.
  const finished = useFinishedTasks();
  const [sheetId, setSheetId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ editing: AgentSchedule | null } | null>(null);

  const scheduleName = useMemo(() => new Map((schedules.data ?? []).map((s) => [s.id, s.name])), [schedules.data]);
  const now = Date.now();
  const recentFailures = (finished.data ?? []).filter((t) => t.status === "failed" && t.finishedAt && now - new Date(t.finishedAt).getTime() < RECENT_FAILURE_MS && !t.scheduleId);
  const rest = (finished.data ?? []).filter((t) => !recentFailures.includes(t));
  const openTasks = open.data ?? [];
  const cards = [...openTasks, ...recentFailures];
  const list = schedules.data ?? [];
  const activeCount = list.filter((s) => s.active).length;

  return (
    <>
      <PageHeader
        title="Background tasks & schedules"
        subtitle="Work Steward does on its own: tasks it started for you and checks that run on a schedule. Results arrive in chat."
        actions={
          <Button variant="primary" onClick={() => setDialog({ editing: null })}>
            <Plus className="size-4" /> New schedule
          </Button>
        }
      />

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="min-w-0 space-y-6">
          <section aria-labelledby="open-tasks">
            <div className="mb-3 flex items-center justify-between">
              <h2 id="open-tasks" className="flex items-center gap-2 text-sm font-semibold tracking-tight">
                <Bot className="size-4 text-muted-foreground" /> Open tasks
                {openTasks.length > 0 && <span className="tabular font-normal text-muted-foreground">· {openTasks.length}</span>}
              </h2>
            </div>
            {open.isLoading ? (
              <Card>
                <Spinner />
              </Card>
            ) : open.error ? (
              <ErrorNote error={open.error} />
            ) : cards.length ? (
              <div className="space-y-3">
                {cards.map((t) => (
                  <TaskCard key={t.id} task={t} scheduleName={t.scheduleId ? scheduleName.get(t.scheduleId) : undefined} />
                ))}
              </div>
            ) : (
              <Card>
                <Empty icon={<Bot />}>Nothing running. Ask Steward in chat to look into something in the background, or start a schedule.</Empty>
              </Card>
            )}
          </section>

          <Collapsible open={finishedOpen} onOpenChange={setFinishedOpen} asChild>
            <Card className="p-0">
              <CollapsibleTrigger className="flex w-full items-center gap-2 px-5 py-4 text-left">
                <ChevronRight className={cn("size-4 text-muted-foreground transition-transform", finishedOpen && "rotate-90")} aria-hidden />
                <span className="text-sm font-semibold tracking-tight">Finished</span>
                {rest.length > 0 && <span className="tabular text-sm text-muted-foreground">· {rest.length}</span>}
                <span className="ml-auto hidden text-xs text-muted-foreground sm:inline">Done, failed and stopped tasks</span>
              </CollapsibleTrigger>
              <CollapsibleContent className="border-t px-5 py-4">
                {finished.isLoading ? (
                  <Spinner />
                ) : finished.error ? (
                  <ErrorNote error={finished.error} />
                ) : rest.length ? (
                  <ul className="divide-y divide-border/60">
                    {rest.map((t) => (
                      <FinishedRow key={t.id} t={t} />
                    ))}
                  </ul>
                ) : (
                  <Empty>No finished tasks yet.</Empty>
                )}
              </CollapsibleContent>
            </Card>
          </Collapsible>
        </div>

        <div className="min-w-0 space-y-6">
          <Card>
            <CardTitle
              icon={<CalendarClock />}
              description={list.length ? `${activeCount} active · times in ${list[0]?.tz ?? tz}` : undefined}
              action={
                <Button size="sm" onClick={() => setDialog({ editing: null })}>
                  <Plus className="size-3.5" /> New
                </Button>
              }
            >
              Schedules
            </CardTitle>
            {schedules.isLoading ? (
              <Spinner />
            ) : schedules.error ? (
              <ErrorNote error={schedules.error} />
            ) : list.length ? (
              <ScheduleList schedules={list} open={openTasks} onOpen={setSheetId} />
            ) : (
              <Empty icon={<CalendarClock />}>No schedules yet. Ask Steward to check something every day, or once at a set time, and it runs in the background.</Empty>
            )}
            {!schedules.isLoading && list.length < IDEAS_UNDER && (
              <div className={cn(list.length > 0 && "mt-4 border-t pt-4")}>
                <ScheduleIdeas />
              </div>
            )}
          </Card>
        </div>
      </div>

      <ScheduleSheet id={sheetId} onClose={() => setSheetId(null)} onEdit={(s) => setDialog({ editing: s })} />
      <ScheduleDialog open={dialog !== null} onOpenChange={(o) => !o && setDialog(null)} tz={tz} editing={dialog?.editing ?? null} />
    </>
  );
}
