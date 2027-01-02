/** Schedules: one row each, the detail sheet (instruction, baseline, runs) and starter ideas. */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Archive, CalendarClock, ChevronRight, Lightbulb, MessageSquare, Pause, Pencil, Play, Quote } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button as UIButton } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Spinner as UISpinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type AgentSchedule, type AgentTask, type ScheduleListItem, tasksApi } from "../../lib/api.ts";
import { navigate } from "../../lib/router.tsx";
import { TASK_KEYS } from "../../lib/task-live.ts";
import { SCHEDULE_IDEAS, TASK_STATUS, costText, durationText, isOpenStatus, monthlyCostText, nextRunsText, runTimeText, taskDurationMs, timingText } from "../../lib/tasks.ts";
import { Badge, Button, ErrorNote, Spinner, cn } from "../ui.tsx";
import { useScheduleDetail } from "./queries.ts";
import { NowLine, StepList, TaskStatusBadge } from "./TaskCard.tsx";

export const TierBadge = ({ tier }: { tier: AgentSchedule["tier"] }) => <Badge tone={tier === "main" ? "accent" : "neutral"}>{tier === "main" ? "Main model" : "Fast model"}</Badge>;
/** "~$1.92/mo"; a one-time schedule's estimate is for its single run. */
const scheduleCostText = (s: AgentSchedule) => {
  const t = monthlyCostText(s.estMonthlyUsd);
  return t && s.timing.kind === "once" ? `${t.replace("/mo", "")} for the run` : t;
};
const ChangesBadge = () => <Badge tone="info">Only reports changes</Badge>;

function useScheduleActions(s: Pick<AgentSchedule, "id" | "name">, onRun?: () => void) {
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: TASK_KEYS.schedules });
    void qc.invalidateQueries({ queryKey: ["agent-tasks"] });
  };
  const toggle = useMutation({
    mutationFn: (active: boolean) => tasksApi.updateSchedule(s.id, { active }),
    onSuccess: (r) => toast(r.active ? `Resumed “${r.name}”` : `Paused “${r.name}”`),
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
    onSettled: refresh,
  });
  const run = useMutation({
    mutationFn: () => tasksApi.runSchedule(s.id),
    onSuccess: () => {
      toast(`Running “${s.name}” now`);
      onRun?.();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
    onSettled: refresh,
  });
  return { toggle, run };
}

/** "Next: Tomorrow, 20:00" with the next three runs in a tooltip. */
function NextRun({ s }: { s: ScheduleListItem }) {
  if (!s.active) return <span>Paused</span>;
  if (s.timing.kind === "once") return null; // the timing already says when
  const next = s.nextRuns[0] ?? s.nextRunAt;
  if (!next) return <span>No more runs</span>;
  const runs = nextRunsText(s.nextRuns.length ? s.nextRuns : [next], s.tz);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="cursor-default underline decoration-dotted decoration-muted-foreground/50 underline-offset-2">
          Next: {runs[0]}
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <p className="mb-1 font-medium">Next runs</p>
        <ul className="tabular space-y-0.5">
          {runs.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      </TooltipContent>
    </Tooltip>
  );
}

function ScheduleRow({ s, onOpen, running }: { s: ScheduleListItem; onOpen: () => void; running: AgentTask | undefined }) {
  const { toggle, run } = useScheduleActions(s, onOpen);
  const cost = scheduleCostText(s);
  const next = NextRun({ s });
  return (
    <li className={cn("flex items-start gap-3 py-3 first:pt-0 last:pb-0", !s.active && "opacity-90")}>
      <span className={cn("mt-0.5 hidden size-8 shrink-0 sm:grid place-items-center rounded-md border bg-background", s.active ? "text-muted-foreground" : "text-muted-foreground/60")}>
        {s.active ? <CalendarClock className="size-4" /> : <Pause className="size-4" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <button type="button" onClick={onOpen} className="min-w-0 truncate text-left text-sm font-medium text-foreground hover:underline hover:underline-offset-4">
            {s.name}
          </button>
          <TierBadge tier={s.tier} />
          {s.reportOnlyChanges && <ChangesBadge />}
          {running?.status === "waiting_approval" && <TaskStatusBadge status={running.status} />}
        </div>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          <span>{timingText(s.timing, s.tz)}</span>
          {next && (
            <>
              <span aria-hidden>·</span>
              {next}
            </>
          )}
          {cost && (
            <>
              <span aria-hidden>·</span>
              <span className="tabular">{cost}</span>
            </>
          )}
        </p>
        {!s.active && s.pausedReason && <p className="mt-1 text-xs text-[color-mix(in_oklab,var(--warning)_75%,var(--foreground))]">{s.pausedReason}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            {running ? (
              <UIButton variant="ghost" size="icon-sm" onClick={onOpen} aria-label={`${s.name} is running: open its runs`}>
                <UISpinner className="size-3.5 text-brand" />
              </UIButton>
            ) : (
              <UIButton variant="ghost" size="icon-sm" onClick={() => run.mutate()} disabled={run.isPending} aria-label={`Run ${s.name} now`}>
                <Play className="size-3.5" />
              </UIButton>
            )}
          </TooltipTrigger>
          <TooltipContent>{running ? `${TASK_STATUS[running.status].label}: open its runs` : "Run now"}</TooltipContent>
        </Tooltip>
        <Switch checked={s.active} disabled={toggle.isPending} onCheckedChange={(v) => toggle.mutate(v)} aria-label={s.active ? `Pause ${s.name}` : `Resume ${s.name}`} />
      </div>
    </li>
  );
}

export function ScheduleList({ schedules, open, onOpen }: { schedules: ScheduleListItem[]; open: AgentTask[]; onOpen: (id: string) => void }) {
  // Active first, then by next run.
  const sorted = [...schedules].sort((a, b) => Number(b.active) - Number(a.active) || (a.nextRuns[0] ?? "~").localeCompare(b.nextRuns[0] ?? "~"));
  return (
    <ul className="divide-y divide-border/60">
      {sorted.map((s) => (
        <ScheduleRow key={s.id} s={s} onOpen={() => onOpen(s.id)} running={open.find((t) => t.scheduleId === s.id)} />
      ))}
    </ul>
  );
}

// ---------- Sheet ----------
function RunRow({ t, tz }: { t: AgentTask; tz: string }) {
  const [open, setOpen] = useState(isOpenStatus(t.status));
  const dur = taskDurationMs(t);
  const summary = t.status === "failed" || t.status === "stopped" ? t.error : t.quiet ? "Nothing changed, so Steward stayed quiet." : t.result;
  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <li className="rounded-md border">
        <CollapsibleTrigger className="flex w-full items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/50">
          <ChevronRight className={cn("mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="tabular text-[13px] font-medium">{runTimeText(t.startedAt ?? t.createdAt, tz)}</span>
              <TaskStatusBadge status={t.status} />
              {t.quiet && t.status === "done" && <Badge>Quiet</Badge>}
            </div>
            {!open && summary && <p className="mt-0.5 truncate text-xs text-muted-foreground">{summary}</p>}
          </div>
          <span className="tabular shrink-0 pt-px font-mono text-[11px] text-muted-foreground">
            {dur !== null && `${durationText(dur)} · `}
            {costText(t.costUsd)}
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 border-t px-3 py-2.5">
          {isOpenStatus(t.status) && <NowLine task={t} />}
          {summary && <p className={cn("text-[13px] whitespace-pre-wrap", t.status === "failed" ? "text-danger" : "text-foreground")}>{summary}</p>}
          {t.steps.length > 0 && <StepList steps={t.steps} />}
        </CollapsibleContent>
      </li>
    </Collapsible>
  );
}

export function ScheduleSheet({ id, onClose, onEdit }: { id: string | null; onClose: () => void; onEdit: (s: AgentSchedule) => void }) {
  const qc = useQueryClient();
  const detail = useScheduleDetail(id);
  const s = detail.data;
  const { toggle, run } = useScheduleActions(s ?? { id: id ?? "", name: "" });
  const archive = useMutation({
    mutationFn: () => tasksApi.archiveSchedule(id!),
    onSuccess: () => {
      toast(`Archived “${s?.name}”`);
      void qc.invalidateQueries({ queryKey: TASK_KEYS.schedules });
      onClose();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });
  const running = s?.runs.find((r) => isOpenStatus(r.status));
  const cost = s ? scheduleCostText(s) : null;
  const quote = s?.ownerQuote.replace(/^Created in the dashboard: /, "");
  return (
    <Sheet open={Boolean(id)} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full gap-0 sm:max-w-lg">
        {!s ? (
          detail.error ? (
            <div className="p-6">
              <ErrorNote error={detail.error} />
            </div>
          ) : (
            <Spinner />
          )
        ) : (
          <>
            <SheetHeader className="gap-2 border-b px-6 py-5">
              <div className="flex flex-wrap items-center gap-2 pr-8">
                <SheetTitle className="text-base tracking-tight">{s.name}</SheetTitle>
                <TierBadge tier={s.tier} />
                {s.reportOnlyChanges && <ChangesBadge />}
              </div>
              <SheetDescription className="text-[13px]">
                {timingText(s.timing, s.tz)}
                {s.active ? (s.nextRunAt ? ` · next ${runTimeText(s.nextRunAt, s.tz)}` : "") : " · paused"}
                {cost && ` · ${cost}`}
              </SheetDescription>
              {!s.active && s.pausedReason && <p className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-foreground">{s.pausedReason}</p>}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button size="sm" variant="primary" onClick={() => run.mutate()} loading={run.isPending} disabled={Boolean(running)}>
                  <Play className="size-3.5" /> {running ? "Running…" : "Run now"}
                </Button>
                <Button size="sm" onClick={() => onEdit(s)}>
                  <Pencil className="size-3.5" /> Edit
                </Button>
                <label className="ml-auto inline-flex items-center gap-2 text-xs text-muted-foreground">
                  {s.active ? "Active" : "Paused"}
                  <Switch checked={s.active} disabled={toggle.isPending} onCheckedChange={(v) => toggle.mutate(v)} aria-label={s.active ? "Pause schedule" : "Resume schedule"} />
                </label>
              </div>
            </SheetHeader>

            <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
              <section>
                <h3 className="label mb-1.5">Instruction</h3>
                <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-foreground">{s.instruction}</p>
                {quote && quote !== s.instruction && (
                  <p className="mt-2 flex gap-1.5 text-xs text-muted-foreground">
                    <Quote className="mt-0.5 size-3 shrink-0" aria-hidden />
                    <span>
                      You asked: “<span className="italic">{quote}</span>”
                    </span>
                  </p>
                )}
              </section>

              {s.reportOnlyChanges && (
                <section>
                  <h3 className="label mb-1.5">Last reported result</h3>
                  {s.baseline ? (
                    <p className="rounded-md border bg-muted/40 px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap">{s.baseline}</p>
                  ) : (
                    <p className="text-[13px] text-muted-foreground">Nothing reported yet. The first run sets the baseline.</p>
                  )}
                  <p className="mt-1 text-xs text-muted-foreground">Steward compares each run with this and only messages you when something changed.</p>
                </section>
              )}

              <section>
                <h3 className="label mb-1.5">Runs {s.runs.length > 0 && <span className="font-normal normal-case">· last {s.runs.length}</span>}</h3>
                {s.runs.length ? (
                  <ul className="space-y-1.5">
                    {s.runs.map((t) => (
                      <RunRow key={t.id} t={t} tz={s.tz} />
                    ))}
                  </ul>
                ) : (
                  <p className="text-[13px] text-muted-foreground">No runs yet.</p>
                )}
              </section>

              <section className="border-t pt-4">
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button size="sm" variant="danger">
                      <Archive className="size-3.5" /> Archive schedule
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Archive “{s.name}”?</AlertDialogTitle>
                      <AlertDialogDescription>Future runs stop. Past runs and their cost stay in Usage. You can ask Steward in chat to set it up again.</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Keep it</AlertDialogCancel>
                      <AlertDialogAction onClick={() => archive.mutate()} className="bg-destructive text-white hover:bg-destructive/90">
                        Archive
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </section>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

// ---------- Ideas ----------
export function ScheduleIdeas() {
  return (
    <div>
      <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Lightbulb className="size-3.5" aria-hidden /> Ideas to start from
      </p>
      <ul className="grid gap-2">
        {SCHEDULE_IDEAS.map((idea) => (
          <li key={idea}>
            <button
              type="button"
              onClick={() => navigate(`/chat?draft=${encodeURIComponent(idea)}`)}
              className="group flex w-full items-start gap-2.5 rounded-md border border-dashed px-3 py-2 text-left text-[13px] text-muted-foreground transition-colors hover:border-solid hover:bg-muted/50 hover:text-foreground"
            >
              <MessageSquare className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1">{idea}</span>
              <span className="hidden shrink-0 text-xs font-medium text-foreground group-hover:inline">Ask in chat</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
