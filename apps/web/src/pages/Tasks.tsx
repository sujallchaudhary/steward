import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Circle, Plus, Repeat, X } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, Empty, ErrorNote, Input, PageHeader, Select, Spinner, cn } from "../components/ui.tsx";
import { type Overview, type Task, type TaskKind, api } from "../lib/api.ts";
import { dayTime } from "../lib/format.ts";

const TABS = [
  { id: "open", label: "Open", query: "" },
  { id: "commitment", label: "Promises", query: "kind=commitment" },
  { id: "follow_up", label: "Waiting on", query: "kind=follow_up" },
  { id: "done", label: "Done", query: "status=done" },
] as const;

const PRIORITY: Record<number, { label: string; tone: "bad" | "warn" | "neutral" } | undefined> = {
  2: { label: "urgent", tone: "bad" },
  1: { label: "high", tone: "warn" },
};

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
  const update = useMutation({
    mutationFn: (v: { id: string; status: Task["status"] }) => api.patch(`/api/tasks/${v.id}`, { status: v.status }),
    onSuccess: () => qc.invalidateQueries(),
  });

  return (
    <>
      <PageHeader title="Tasks" subtitle="Tasks, promises you made, and things you're waiting on. Steward's chat and nudges use the same list." />
      <Card className="mb-5">
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (title.trim()) create.mutate();
          }}
        >
          <Input className="min-w-56 flex-1" placeholder="Add a task…" value={title} onChange={(e) => setTitle(e.target.value)} />
          <Select className="w-36" value={kind} onChange={(e) => setKind(e.target.value as TaskKind)}>
            <option value="task">Task</option>
            <option value="commitment">Promise</option>
            <option value="follow_up">Waiting on</option>
          </Select>
          <Input className="w-44" type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} aria-label="Due" />
          <Button variant="primary" type="submit" loading={create.isPending} disabled={!title.trim()}>
            <Plus className="size-4" /> Add
          </Button>
        </form>
        <ErrorNote error={create.error} />
      </Card>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={cn(
              "rounded-full px-3 py-1.5 text-sm",
              tab === t.id ? "bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900" : "text-stone-600 hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-stone-800",
            )}
          >
            {t.label}
          </button>
        ))}
        <Input className="ml-auto w-56" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>

      <Card className="p-0">
        {isLoading ? (
          <Spinner />
        ) : error ? (
          <div className="p-5"><ErrorNote error={error} /></div>
        ) : !data?.length ? (
          <Empty>Nothing here.</Empty>
        ) : (
          <ul className="divide-y divide-stone-100 dark:divide-stone-800">
            {data.map((t) => (
              <li key={t.id} className="flex items-center gap-3 px-5 py-3">
                <button
                  onClick={() => update.mutate({ id: t.id, status: t.status === "done" ? "next" : "done" })}
                  className={cn("text-stone-400 hover:text-emerald-600", t.status === "done" && "text-emerald-600")}
                  aria-label={t.status === "done" ? "Reopen" : "Complete"}
                >
                  {t.status === "done" ? <Check className="size-4" /> : <Circle className="size-4" />}
                </button>
                <div className="min-w-0 flex-1">
                  <p className={cn("text-sm", t.status === "done" && "text-stone-400 line-through")}>{t.title}</p>
                  <p className="flex flex-wrap items-center gap-x-2 text-xs text-stone-500 dark:text-stone-400">
                    {t.person && <span>{t.kind === "follow_up" ? "from" : "with"} {t.person}</span>}
                    {t.dueAt && <span>due {dayTime(t.dueAt, tz)}</span>}
                    {t.scheduledFor && <span>planned {t.scheduledFor}</span>}
                    {t.estMin && <span>{t.estMin} min</span>}
                    {t.recurrence && (
                      <span className="inline-flex items-center gap-1">
                        <Repeat className="size-3" />
                        {t.recurrence}
                      </span>
                    )}
                  </p>
                </div>
                {PRIORITY[t.priority] && <Badge tone={PRIORITY[t.priority]!.tone}>{PRIORITY[t.priority]!.label}</Badge>}
                {t.kind !== "task" && <Badge tone="accent">{t.kind === "commitment" ? "promise" : "waiting"}</Badge>}
                <Badge>{t.status}</Badge>
                {t.status !== "done" && t.status !== "dropped" && (
                  <button onClick={() => update.mutate({ id: t.id, status: "dropped" })} className="text-stone-300 hover:text-red-500" aria-label="Drop">
                    <X className="size-4" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
