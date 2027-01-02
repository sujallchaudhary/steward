/**
 * Background tasks inside the chat page, kept out of pages/Chat.tsx so it needs only a few lines:
 * - `TaskChips`: "Task started · <title>" under the assistant reply to the message that started a task;
 * - `TasksLine`: "2 tasks running · Checking Hajiri attendance" above the composer (→ /background);
 * - `useChatDraft`: reads `?draft=` (from the schedule ideas) into the composer once.
 */
import { Bot, CircleCheck, CircleX, Square } from "lucide-react";
import { useEffect } from "react";
import { Spinner as UISpinner } from "@/components/ui/spinner";
import type { AgentTask, ChatMessage } from "../lib/api.ts";
import { Link, useQueryParam } from "../lib/router.tsx";
import { TASK_STATUS, tasksLineText } from "../lib/tasks.ts";
import { useFinishedTasks, useOpenTasks } from "./background/queries.ts";
import { cn } from "./ui.tsx";

/** Tasks a message started: the task's source is this message, or the user message right before this reply. */
function useTasksFor(m: ChatMessage, prev: ChatMessage | undefined): AgentTask[] {
  const open = useOpenTasks();
  const finished = useFinishedTasks();
  if (m.role !== "assistant") return [];
  const ids = new Set([m.id, ...(prev?.role === "user" ? [prev.id] : [])]);
  return [...(open.data ?? []), ...(finished.data ?? [])].filter((t) => t.sourceMessageId !== null && ids.has(t.sourceMessageId));
}

const CHIP_LABEL: Record<AgentTask["status"], string> = {
  queued: "Task queued",
  working: "Task started",
  waiting_approval: "Needs approval",
  done: "Task done",
  failed: "Task failed",
  stopped: "Task stopped",
};

export function TaskChips({ m, prev }: { m: ChatMessage; prev?: ChatMessage }) {
  const tasks = useTasksFor(m, prev);
  if (!tasks.length) return null;
  return (
    <div className="-mt-3 flex flex-wrap gap-1.5">
      {tasks.map((t) => {
        const Icon = t.status === "done" ? CircleCheck : t.status === "failed" ? CircleX : t.status === "stopped" ? Square : null;
        return (
          <Link
            key={t.id}
            href={t.status === "waiting_approval" ? "/inbox" : "/background"}
            className={cn(
              "inline-flex max-w-full items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 text-xs text-muted-foreground shadow-xs transition-colors hover:bg-accent hover:text-foreground",
              t.status === "waiting_approval" && "border-warning/40",
              t.status === "failed" && "border-danger/30",
            )}
            title={TASK_STATUS[t.status].label}
          >
            {Icon ? (
              <Icon className={cn("size-3.5 shrink-0", t.status === "done" ? "text-success" : t.status === "failed" ? "text-danger" : "")} aria-hidden />
            ) : t.status === "working" ? (
              <UISpinner className="size-3 shrink-0 text-brand" />
            ) : (
              <Bot className="size-3.5 shrink-0" aria-hidden />
            )}
            <span className="shrink-0 font-medium whitespace-nowrap text-foreground">{CHIP_LABEL[t.status]}</span>
            <span aria-hidden>·</span>
            <span className="min-w-0 truncate">{t.title}</span>
          </Link>
        );
      })}
    </div>
  );
}

export function TasksLine({ className }: { className?: string }) {
  const { data: open = [] } = useOpenTasks();
  const text = tasksLineText(open);
  if (!text) return null;
  const waiting = open.some((t) => t.status === "waiting_approval");
  return (
    <Link
      href="/background"
      className={cn("mb-2 flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground", className)}
      aria-label={`${text}. Open background tasks`}
    >
      {open.some((t) => t.status === "working") ? <UISpinner className="size-3 shrink-0 text-brand" /> : <Bot className="size-3.5 shrink-0" aria-hidden />}
      <span className="min-w-0 truncate">{text}</span>
      {waiting && <span className="ml-auto size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />}
    </Link>
  );
}

/** `/chat?draft=…` fills the composer once, then drops the param so a reload doesn't refill it. */
export function useChatDraft(setText: (t: string) => void) {
  const draft = useQueryParam("draft");
  useEffect(() => {
    if (!draft) return;
    setText(draft);
    const url = new URL(window.location.href);
    url.searchParams.delete("draft");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, [draft, setText]);
}
