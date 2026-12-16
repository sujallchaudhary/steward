import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Target } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, Empty, ErrorNote, Input, PageHeader, Select, Spinner } from "../components/ui.tsx";
import { type Goal, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Habits } from "../components/Habits.tsx";

export function Goals() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["goals"], queryFn: () => api.get<Goal[]>("/api/goals?all=1") });
  const [title, setTitle] = useState("");
  const [why, setWhy] = useState("");
  const [area, setArea] = useState("");
  const [horizon, setHorizon] = useState<Goal["horizon"]>("quarter");
  const create = useMutation({
    mutationFn: () => api.post("/api/goals", { title, why: why || undefined, area: area || undefined, horizon }),
    onSuccess: () => {
      setTitle("");
      setWhy("");
      void qc.invalidateQueries();
    },
  });
  const setStatus = useMutation({
    mutationFn: (v: { id: string; status: Goal["status"] }) => api.patch(`/api/goals/${v.id}`, { status: v.status }),
    onSuccess: () => qc.invalidateQueries(),
  });
  const active = data?.filter((g) => g.status === "active") ?? [];
  const other = data?.filter((g) => g.status !== "active") ?? [];
  const daysSince = (g: Goal) => (g.lastTouchedAt ? (Date.now() - new Date(g.lastTouchedAt).getTime()) / 86_400_000 : Infinity);

  return (
    <>
      <PageHeader title="Goals" subtitle="What you're working toward, and the habits that get you there. Steward notices when a goal goes quiet and suggests a small next step." />
      <Card className="mb-6">
        <form
          className="grid gap-2 md:grid-cols-[2fr_2fr_1fr_1fr_auto]"
          onSubmit={(e) => {
            e.preventDefault();
            if (title.trim()) create.mutate();
          }}
        >
          <Input placeholder="New goal, e.g. Learn Rust" value={title} onChange={(e) => setTitle(e.target.value)} />
          <Input placeholder="Why it matters" value={why} onChange={(e) => setWhy(e.target.value)} />
          <Input placeholder="Area" value={area} onChange={(e) => setArea(e.target.value)} />
          <Select value={horizon} onChange={(e) => setHorizon(e.target.value as Goal["horizon"])}>
            <option value="week">This week</option>
            <option value="quarter">Quarter</option>
            <option value="year">Year</option>
            <option value="someday">Someday</option>
          </Select>
          <Button variant="primary" type="submit" loading={create.isPending} disabled={!title.trim()}>
            <Plus className="size-4" /> Add
          </Button>
        </form>
        <ErrorNote error={create.error} />
      </Card>

      {isLoading ? (
        <Spinner />
      ) : error ? (
        <ErrorNote error={error} />
      ) : active.length === 0 ? (
        <Card><Empty>No active goals yet. Add one above, or tell Steward what you're working toward.</Empty></Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {active.map((g) => {
            const quiet = daysSince(g) >= 7;
            return (
              <Card key={g.id} className="flex flex-col">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <h3 className="flex items-center gap-2 font-medium">
                    <Target className="size-4 shrink-0 text-accent" />
                    {g.title}
                  </h3>
                  <Badge>{g.horizon}</Badge>
                </div>
                {g.why && <p className="mb-3 text-sm text-stone-600 dark:text-stone-300">{g.why}</p>}
                <div className="mt-auto flex flex-wrap items-center gap-2 pt-2 text-xs text-stone-500">
                  {g.area && <Badge tone="info">{g.area}</Badge>}
                  <Badge tone={quiet ? "warn" : "good"}>{g.lastTouchedAt ? `touched ${relative(g.lastTouchedAt)}` : "not started"}</Badge>
                  <span className="ml-auto flex gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setStatus.mutate({ id: g.id, status: "paused" })}>Pause</Button>
                    <Button size="sm" variant="ghost" onClick={() => setStatus.mutate({ id: g.id, status: "done" })}>Done</Button>
                  </span>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {other.length > 0 && (
        <div className="mt-8">
          <h2 className="mb-3 text-sm font-semibold text-stone-500">Paused & finished</h2>
          <div className="flex flex-wrap gap-2">
            {other.map((g) => (
              <button key={g.id} onClick={() => setStatus.mutate({ id: g.id, status: "active" })} title="Reactivate">
                <Badge tone={g.status === "done" ? "good" : "neutral"}>
                  {g.title} · {g.status}
                </Badge>
              </button>
            ))}
          </div>
        </div>
      )}

      <Habits />
    </>
  );
}
