/** One background task: status, live "now" line, step checklist, Stop and the approval link. */
import { ArrowUpRight, Check, Repeat, Square, X } from "lucide-react";
import { useState } from "react";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Spinner as UISpinner } from "@/components/ui/spinner";
import type { AgentTask, TaskStep } from "../../lib/api.ts";
import { relative } from "../../lib/format.ts";
import { Link } from "../../lib/router.tsx";
import { TASK_STATUS, costText, durationText, isOpenStatus } from "../../lib/tasks.ts";
import { Badge, Button, cn } from "../ui.tsx";
import { useStopTask } from "./queries.ts";

/** Steps shown before "Show activity". */
const STEP_PREVIEW = 4;

export function TaskStatusBadge({ status }: { status: AgentTask["status"] }) {
  const s = TASK_STATUS[status];
  return (
    <Badge tone={s.tone}>
      {status === "working" && <span className="size-1.5 animate-pulse rounded-full bg-brand" aria-hidden />}
      {s.label}
    </Badge>
  );
}

export function StepIcon({ status }: { status: TaskStep["status"] }) {
  if (status === "running") return <UISpinner className="size-3.5 text-brand" aria-label="Running" />;
  if (status === "ok") return <Check className="size-3.5 text-success" aria-label="Done" />;
  return <X className="size-3.5 text-danger" aria-label="Failed" />;
}

export function StepList({ steps, className }: { steps: TaskStep[]; className?: string }) {
  return (
    <ol className={cn("space-y-1", className)}>
      {steps.map((s, i) => (
        <li key={`${s.at}-${i}`} className="flex items-center gap-2 text-[13px]">
          <span className="grid size-4 shrink-0 place-items-center">
            <StepIcon status={s.status} />
          </span>
          <span className={cn("min-w-0 flex-1 truncate", s.status === "running" ? "text-foreground" : "text-muted-foreground")} title={s.label}>
            {s.label}
          </span>
          {s.ms !== undefined && <span className="tabular shrink-0 font-mono text-[11px] text-muted-foreground">{durationText(s.ms)}</span>}
        </li>
      ))}
    </ol>
  );
}

/** The live line: shimmers while the task works. */
export function NowLine({ task, className }: { task: AgentTask; className?: string }) {
  const text = task.status === "failed" ? task.error : task.nowLine;
  if (!text) return null;
  if (task.status === "working") return <Shimmer as="p" className={cn("max-w-full truncate text-[13px]", className)}>{text}</Shimmer>;
  return <p className={cn("text-[13px]", task.status === "failed" ? "text-danger" : "text-muted-foreground", className)}>{text}</p>;
}

const originText = (t: AgentTask, scheduleName?: string) =>
  t.origin === "schedule" ? (scheduleName ? `Schedule · ${scheduleName}` : "From a schedule") : t.origin === "chat" ? "From chat" : "Started by hand";

export function TaskCard({ task, scheduleName }: { task: AgentTask; scheduleName?: string }) {
  const [showAll, setShowAll] = useState(false);
  const stop = useStopTask();
  const open = isOpenStatus(task.status);
  const steps = showAll ? task.steps : task.steps.slice(-STEP_PREVIEW);
  const hidden = task.steps.length - STEP_PREVIEW;
  return (
    <article
      aria-label={task.title}
      className={cn(
        "rounded-lg border bg-card p-4 text-card-foreground shadow-xs",
        task.status === "waiting_approval" && "border-warning/40",
        task.status === "failed" && "border-danger/30",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium leading-snug text-foreground">{task.title}</h3>
          <NowLine task={task} className="mt-0.5" />
        </div>
        <TaskStatusBadge status={task.status} />
      </div>

      {task.steps.length > 0 && (
        <div className="mt-3 border-t pt-3">
          <StepList steps={steps} />
          {hidden > 0 && (
            <button type="button" onClick={() => setShowAll((v) => !v)} className="mt-2 text-xs font-medium text-muted-foreground hover:text-foreground" aria-expanded={showAll}>
              {showAll ? "Hide activity" : `Show activity (${task.steps.length} steps)`}
            </button>
          )}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          {task.origin === "schedule" && <Repeat className="size-3" aria-hidden />}
          <span>{originText(task, scheduleName)}</span>
          <span aria-hidden>·</span>
          <span>{task.finishedAt ? `ended ${relative(task.finishedAt)}` : task.startedAt ? `started ${relative(task.startedAt)}` : `added ${relative(task.createdAt)}`}</span>
          {task.costUsd > 0 && (
            <>
              <span aria-hidden>·</span>
              <span className="tabular">{costText(task.costUsd)}</span>
            </>
          )}
        </p>
        <div className="flex items-center gap-1.5">
          {task.status === "waiting_approval" && (
            <Link href="/inbox" className="inline-flex h-8 items-center gap-1 rounded-md border bg-background px-2.5 text-xs font-medium shadow-xs transition-colors hover:bg-accent">
              Review approval <ArrowUpRight className="size-3" />
            </Link>
          )}
          {open && (
            <Button size="sm" variant="ghost" onClick={() => stop.mutate(task)} loading={stop.isPending && stop.variables?.id === task.id} aria-label={`Stop ${task.title}`}>
              <Square className="size-3" /> Stop
            </Button>
          )}
        </div>
      </div>
    </article>
  );
}
