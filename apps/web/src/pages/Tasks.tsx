import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlarmClock, Ban, CalendarClock, Check, CheckCircle2, Clock, CornerDownLeft, Handshake, Hourglass, ListTodo, MoreHorizontal, Repeat, RotateCcw, Search, User, X } from "lucide-react";
import { type ReactNode, useState } from "react";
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
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, PageHeader, Spinner, StatusDot, type Tone, cn } from "../components/ui.tsx";
import { type Overview, type Reminder, type RemindersOverview, type Task, type TaskKind, api } from "../lib/api.ts";
import { dayTime } from "../lib/format.ts";
import { RiskBadge, useRisks } from "../components/Week.tsx";

const TABS = [
  { id: "open", label: "Open", query: "" },
  { id: "commitment", label: "Promises", query: "kind=commitment" },
  { id: "follow_up", label: "Waiting on", query: "kind=follow_up" },
  { id: "done", label: "Done", query: "status=done" },
] as const;

const PRIORITY: Record<number, { label: string; tone: "bad" | "warn" | "neutral" } | undefined> = {
  2: { label: "Urgent", tone: "bad" },
  1: { label: "High", tone: "warn" },
};

const STATUS: Record<Task["status"], { label: string; tone: Tone }> = {
  inbox: { label: "Inbox", tone: "neutral" },
  next: { label: "Next", tone: "accent" },
  scheduled: { label: "Scheduled", tone: "info" },
  waiting: { label: "Waiting", tone: "warn" },
  done: { label: "Done", tone: "good" },
  dropped: { label: "Dropped", tone: "neutral" },
};

const KIND_OPTIONS: Array<{ value: TaskKind; label: string; icon: typeof ListTodo }> = [
  { value: "task", label: "Task", icon: ListTodo },
  { value: "commitment", label: "Promise", icon: Handshake },
  { value: "follow_up", label: "Waiting on", icon: Hourglass },
];

const shortDue = (iso: string, tz: string) => {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: tz }).format(d);
  const at = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz }).format(d);
  return `${day}, ${at}`;
};
const DAY_NAME: Record<string, string> = { MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun" };
/** "weekly:MO,TH" → "Mon, Thu"; other rules pass through. */
const recurrenceText = (r: string) => (r.startsWith("weekly:") ? r.slice(7).split(",").map((c) => DAY_NAME[c] ?? c).join(", ") : r);
/** The composer's datetime-local value, shown compactly. */
const localDue = (v: string) => {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);
};

/** One meta item in a row: small muted icon + text. */
function Meta({ icon, children, className, title }: { icon?: ReactNode; children: ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={cn("inline-flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground [&_svg]:size-3 [&_svg]:shrink-0", className)}>
      {icon}
      {children}
    </span>
  );
}

function TaskMeta({ t, tz }: { t: Task; tz: string }) {
  const overdue = !!t.dueAt && t.status !== "done" && t.status !== "dropped" && new Date(t.dueAt).getTime() < Date.now();
  return (
    <>
      {t.person && <Meta icon={<User />}>{t.kind === "follow_up" ? "from" : "with"} {t.person}</Meta>}
      {t.scheduledFor && <Meta icon={<CalendarClock />}>planned {t.scheduledFor}</Meta>}
      {t.estMin && <Meta icon={<Clock />}>{t.estMin}m</Meta>}
      {t.recurrence && <Meta icon={<Repeat />}>{recurrenceText(t.recurrence)}</Meta>}
      {t.dueAt && (
        <Meta title={`Due ${dayTime(t.dueAt, tz)}`} className={cn("tabular", overdue && "font-medium text-danger")}>
          {shortDue(t.dueAt, tz)}
        </Meta>
      )}
    </>
  );
}

function TaskRow({ t, tz, risk, onStatus }: { t: Task; tz: string; risk: ReturnType<ReturnType<typeof useRisks>["get"]>; onStatus: (status: Task["status"]) => void }) {
  const done = t.status === "done";
  const closed = done || t.status === "dropped";
  const priority = PRIORITY[t.priority];
  const st = STATUS[t.status];
  return (
    <li className="group flex min-h-11 items-center gap-3 px-4 py-2 transition-colors hover:bg-muted/50">
      <button
        onClick={() => onStatus(done ? "next" : "done")}
        className={cn(
          "flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none",
          done ? "border-success bg-success text-background" : "border-muted-foreground/45 text-transparent hover:border-success hover:text-success",
        )}
        aria-label={done ? `Reopen ${t.title}` : `Complete ${t.title}`}
      >
        <Check className="size-2.5" strokeWidth={3.5} />
      </button>

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cn("truncate text-sm text-foreground", closed && "text-muted-foreground line-through decoration-muted-foreground/50")}>{t.title}</span>
          {!closed && <RiskBadge risk={risk} />}
          {priority && <Badge tone={priority.tone}>{priority.label}</Badge>}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 md:hidden">
          <TaskMeta t={t} tz={tz} />
        </div>
      </div>

      <div className="hidden shrink-0 items-center gap-3 md:flex">
        <TaskMeta t={t} tz={tz} />
      </div>
      {t.kind !== "task" && (
        <Badge className="hidden sm:inline-flex">
          {t.kind === "commitment" ? <Handshake /> : <Hourglass />}
          {t.kind === "commitment" ? "Promise" : "Waiting"}
        </Badge>
      )}
      <span className="hidden w-20 shrink-0 sm:block">
        <StatusDot tone={st.tone}>{st.label}</StatusDot>
      </span>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <UIButton
            variant="ghost"
            size="icon-xs"
            aria-label={`Actions for ${t.title}`}
            className="text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
          >
            <MoreHorizontal />
          </UIButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          {done ? (
            <DropdownMenuItem onSelect={() => onStatus("next")}>
              <RotateCcw /> Reopen
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onSelect={() => onStatus("done")}>
              <CheckCircle2 /> Mark complete
            </DropdownMenuItem>
          )}
          {!closed && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => onStatus("dropped")}>
                <Ban /> Drop task
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

export function Tasks() {
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("open");
  const [q, setQ] = useState("");
  const qc = useQueryClient();
  const tz = qc.getQueryData<Overview>(["overview"])?.profile.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const query = TABS.find((t) => t.id === tab)!.query;
  const { data, isLoading, error } = useQuery({
    queryKey: ["tasks", tab, q],
    queryFn: () => api.get<Task[]>(`/api/tasks?${query}${q ? `&q=${encodeURIComponent(q)}` : ""}`),
  });

  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<TaskKind>("task");
  const [due, setDue] = useState("");
  const create = useMutation({
    mutationFn: () => api.post<Task>("/api/tasks", { title, kind, due: due || undefined }),
    onSuccess: () => {
      setTitle("");
      setDue("");
      void qc.invalidateQueries();
    },
  });
  const risks = useRisks();
  const update = useMutation({
    mutationFn: (v: { id: string; status: Task["status"] }) => api.patch(`/api/tasks/${v.id}`, { status: v.status }),
    onSuccess: () => qc.invalidateQueries(),
  });

  return (
    <>
      <PageHeader title="Tasks" subtitle="Tasks, promises you made, and things you're waiting on. Steward's chat and nudges use the same list." />

      {/* Composer */}
      <form
        className="mb-6 overflow-hidden rounded-lg border bg-card shadow-xs transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/15"
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim()) create.mutate();
        }}
      >
        <div className="flex items-center gap-2.5 px-4">
          <span className="flex size-4 shrink-0 rounded-full border border-dashed border-muted-foreground/45" aria-hidden />
          <input
            className="h-12 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            placeholder="Add a task, a promise, or something you're waiting on…"
            aria-label="Task title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t bg-muted/30 px-3 py-2">
          <ToggleGroup type="single" variant="outline" size="sm" value={kind} onValueChange={(v) => v && setKind(v as TaskKind)} aria-label="Kind">
            {KIND_OPTIONS.map((o) => (
              <ToggleGroupItem key={o.value} value={o.value} className="h-7 gap-1.5 bg-background px-2.5 text-xs text-muted-foreground hover:text-foreground data-[state=on]:bg-accent data-[state=on]:text-foreground dark:bg-transparent dark:data-[state=on]:bg-input/60">
                <o.icon className="size-3.5" />
                {o.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Popover>
            <PopoverTrigger asChild>
              <UIButton type="button" variant="outline" size="sm" className={cn("h-7 gap-1.5 px-2.5 text-xs font-medium", due ? "text-foreground" : "text-muted-foreground")}>
                <CalendarClock className="size-3.5" />
                {due ? <span className="tabular">{localDue(due)}</span> : "Due date"}
              </UIButton>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 p-3">
              <p className="mb-2 text-xs font-medium text-muted-foreground">Due</p>
              <Input type="datetime-local" className="tabular h-8 text-[13px]" value={due} onChange={(e) => setDue(e.target.value)} aria-label="Due" />
              {due && (
                <UIButton type="button" variant="ghost" size="sm" className="mt-2 h-7 w-full text-xs text-muted-foreground" onClick={() => setDue("")}>
                  <X className="size-3.5" /> Clear due date
                </UIButton>
              )}
            </PopoverContent>
          </Popover>
          <div className="ml-auto flex items-center gap-3">
            <span className="hidden items-center gap-1 text-xs text-muted-foreground sm:inline-flex">
              <CornerDownLeft className="size-3" /> to add
            </span>
            <Button variant="primary" size="sm" type="submit" loading={create.isPending} disabled={!title.trim()}>
              Add task
            </Button>
          </div>
        </div>
        {create.error && (
          <div className="border-t px-3 py-2">
            <ErrorNote error={create.error} />
          </div>
        )}
      </form>

      {/* Filters */}
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
          <TabsList className="h-8">
            {TABS.map((t) => (
              <TabsTrigger key={t.id} value={t.id} className="px-3 text-[13px]">
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="relative ml-auto w-full sm:w-60">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            className="h-8 w-full rounded-md border border-input bg-transparent pr-3 pl-8 text-sm shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30"
            placeholder="Filter tasks…"
            aria-label="Search tasks"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border bg-card shadow-xs">
        {isLoading ? (
          <Spinner />
        ) : error ? (
          <div className="p-4">
            <ErrorNote error={error} />
          </div>
        ) : !data?.length ? (
          <Empty icon={<ListTodo />}>{q ? `Nothing matches "${q}".` : tab === "done" ? "Nothing completed yet." : "Nothing here. Add something above, or tell Steward in chat."}</Empty>
        ) : (
          <>
            <ul className="divide-y divide-border/60">
              {data.map((t) => (
                <TaskRow key={t.id} t={t} tz={tz} risk={risks.get(t.id)} onStatus={(status) => update.mutate({ id: t.id, status })} />
              ))}
            </ul>
            <div className="flex items-center justify-between border-t bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
              <span className="tabular">
                {data.length} {data.length === 1 ? "item" : "items"}
              </span>
              {update.isPending && <span>Saving…</span>}
            </div>
          </>
        )}
        {update.error && (
          <div className="border-t p-3">
            <ErrorNote error={update.error} />
          </div>
        )}
      </div>

      <Reminders tz={tz} />
    </>
  );
}

const REMINDER_STATUS: Record<Reminder["status"], { label: string; tone: "good" | "warn" | "bad" | "neutral" | "info" }> = {
  pending: { label: "Upcoming", tone: "info" },
  sent: { label: "Sent", tone: "good" },
  done: { label: "Done", tone: "neutral" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  missed: { label: "Missed", tone: "bad" },
};

/** Reminders fire at their exact minute (set them in chat: "remind me at 5pm…"). */
function Reminders({ tz }: { tz: string }) {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["reminders"], queryFn: () => api.get<RemindersOverview>("/api/reminders") });
  const cancel = useMutation({
    mutationFn: (id: string) => api.post(`/api/reminders/${id}/cancel`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["reminders"] }),
  });
  const rows = [...(data?.upcoming ?? []), ...(data?.recent ?? [])];
  const upcoming = data?.upcoming.length ?? 0;

  return (
    <Card className="mt-6 pb-2">
      <CardTitle icon={<AlarmClock />} description="They fire at the exact minute. Set them in chat." action={upcoming > 0 && <Badge tone="info">{upcoming} upcoming</Badge>}>
        Reminders
      </CardTitle>
      {isLoading ? (
        <Spinner />
      ) : error ? (
        <ErrorNote error={error} />
      ) : !rows.length ? (
        <Empty icon={<AlarmClock />}>No reminders. Ask Steward: "remind me at 5pm to call Mum".</Empty>
      ) : (
        <ul className="-mx-5 divide-y divide-border/60 border-t">
          {rows.map((r) => {
            const unknown = r.status === "sent" && !r.deliveredAt;
            const st = unknown ? { label: "Outcome unknown", tone: "warn" as const } : REMINDER_STATUS[r.status];
            const pending = r.status === "pending";
            return (
              <li key={r.id} className="group flex min-h-11 items-center gap-3 px-5 py-2 transition-colors hover:bg-muted/50">
                <span className="tabular hidden w-32 shrink-0 text-xs text-muted-foreground sm:block">{dayTime(r.fireAt, tz)}</span>
                <div className="min-w-0 flex-1">
                  <p className={cn("truncate text-sm", pending ? "text-foreground" : "text-muted-foreground")}>{r.text}</p>
                  {(r.recurrence || r.kind === "prompt" || (r.lastError && !pending)) && (
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5">
                      <Meta className="tabular sm:hidden">{dayTime(r.fireAt, tz)}</Meta>
                      {r.recurrence && <Meta icon={<Repeat />}>{recurrenceText(r.recurrence)}</Meta>}
                      {r.kind === "prompt" && <Meta>Steward answers it</Meta>}
                      {r.lastError && !pending && <Meta className="text-danger">{r.lastError}</Meta>}
                    </div>
                  )}
                </div>
                <Badge tone={st.tone}>{st.label}</Badge>
                <span className="flex w-6 shrink-0 justify-end">
                  {pending && (
                    <AlertDialog>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <AlertDialogTrigger asChild>
                            <UIButton
                              variant="ghost"
                              size="icon-xs"
                              aria-label="Cancel reminder"
                              disabled={cancel.isPending}
                              className="text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-destructive focus-visible:opacity-100"
                            >
                              <X />
                            </UIButton>
                          </AlertDialogTrigger>
                        </TooltipTrigger>
                        <TooltipContent>Cancel reminder</TooltipContent>
                      </Tooltip>
                      <AlertDialogContent size="sm">
                        <AlertDialogHeader>
                          <AlertDialogTitle>Cancel this reminder?</AlertDialogTitle>
                          <AlertDialogDescription>
                            "{r.text}" won't fire{r.recurrence ? ", and the series stops" : ""}.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Keep</AlertDialogCancel>
                          <AlertDialogAction variant="destructive" onClick={() => cancel.mutate(r.id)}>
                            Cancel reminder
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <ErrorNote error={cancel.error} />
    </Card>
  );
}
