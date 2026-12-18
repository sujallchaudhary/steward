import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CornerDownLeft, Hash, MoreHorizontal, Pause, Play, RotateCcw, Target } from "lucide-react";
import { useState } from "react";
import { Button as UIButton } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, PageHeader, Spinner, StatusDot, cn } from "../components/ui.tsx";
import { type Goal, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Habits } from "../components/Habits.tsx";

const HORIZONS: Array<{ value: Goal["horizon"]; label: string }> = [
  { value: "week", label: "This week" },
  { value: "quarter", label: "Quarter" },
  { value: "year", label: "Year" },
  { value: "someday", label: "Someday" },
];
const HORIZON_LABEL = Object.fromEntries(HORIZONS.map((h) => [h.value, h.label])) as Record<Goal["horizon"], string>;
const STATUS_LABEL: Record<Goal["status"], string> = { active: "Active", paused: "Paused", done: "Done", dropped: "Dropped" };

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

      {/* Composer */}
      <form
        className="mb-6 overflow-hidden rounded-lg border bg-card shadow-xs transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/15"
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim()) create.mutate();
        }}
      >
        <div className="px-4 pt-3 pb-2">
          <input
            className="w-full bg-transparent text-sm font-medium outline-none placeholder:font-normal placeholder:text-muted-foreground"
            placeholder="New goal, e.g. Learn Rust"
            aria-label="Goal"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <input
            className="mt-1.5 w-full bg-transparent text-[13px] text-muted-foreground outline-none placeholder:text-muted-foreground/70"
            placeholder="Why it matters (optional)"
            aria-label="Why it matters"
            value={why}
            onChange={(e) => setWhy(e.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t bg-muted/30 px-3 py-2">
          <ToggleGroup type="single" variant="outline" size="sm" value={horizon} onValueChange={(v) => v && setHorizon(v as Goal["horizon"])} aria-label="Horizon">
            {HORIZONS.map((h) => (
              <ToggleGroupItem key={h.value} value={h.value} className="h-7 bg-background px-2.5 text-xs text-muted-foreground hover:text-foreground data-[state=on]:bg-accent data-[state=on]:text-foreground dark:bg-transparent dark:data-[state=on]:bg-input/60">
                {h.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <label className="flex h-7 items-center gap-1.5 rounded-md border bg-background px-2 text-xs shadow-xs focus-within:border-ring dark:bg-input/30">
            <Hash className="size-3.5 shrink-0 text-muted-foreground" />
            <input className="w-28 bg-transparent text-xs outline-none placeholder:text-muted-foreground" placeholder="Area" aria-label="Area" value={area} onChange={(e) => setArea(e.target.value)} />
          </label>
          <div className="ml-auto flex items-center gap-3">
            <span className="hidden items-center gap-1 text-xs text-muted-foreground sm:inline-flex">
              <CornerDownLeft className="size-3" /> to add
            </span>
            <Button variant="primary" size="sm" type="submit" loading={create.isPending} disabled={!title.trim()}>
              Add goal
            </Button>
          </div>
        </div>
        {create.error && (
          <div className="border-t px-3 py-2">
            <ErrorNote error={create.error} />
          </div>
        )}
      </form>

      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="text-sm font-semibold tracking-tight">Active</h2>
        {active.length > 0 && <span className="tabular text-xs text-muted-foreground">{active.length} goals</span>}
      </div>
      {isLoading ? (
        <Spinner />
      ) : error ? (
        <ErrorNote error={error} />
      ) : active.length === 0 ? (
        <div className="rounded-lg border border-dashed bg-card">
          <Empty icon={<Target />}>No active goals yet. Add one above, or tell Steward what you're working toward.</Empty>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {active.map((g) => {
            const quiet = daysSince(g) >= 7;
            return (
              <div key={g.id} className="group flex flex-col rounded-lg border bg-card shadow-xs transition-colors hover:border-foreground/15">
                <div className="flex items-start gap-2 px-4 pt-4">
                  <h3 className="min-w-0 flex-1 text-sm leading-snug font-semibold tracking-tight">{g.title}</h3>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <UIButton variant="ghost" size="icon-xs" aria-label={`Actions for ${g.title}`} className="-mt-0.5 -mr-1 text-muted-foreground">
                        <MoreHorizontal />
                      </UIButton>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-40">
                      <DropdownMenuItem onSelect={() => setStatus.mutate({ id: g.id, status: "done" })}>
                        <CheckCircle2 /> Mark done
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setStatus.mutate({ id: g.id, status: "paused" })}>
                        <Pause /> Pause
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                <p className={cn("mt-1 line-clamp-2 px-4 text-[13px] leading-relaxed", g.why ? "text-muted-foreground" : "text-muted-foreground/60")}>{g.why ?? "No reason written down."}</p>
                <div className="mt-auto flex flex-wrap items-center gap-2 px-4 pt-4 pb-3">
                  <Badge>{HORIZON_LABEL[g.horizon]}</Badge>
                  {g.area && (
                    <Badge>
                      <Hash />
                      {g.area}
                    </Badge>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2 border-t px-4 py-2.5">
                  <StatusDot tone={!g.lastTouchedAt ? "neutral" : quiet ? "warn" : "good"}>{g.lastTouchedAt ? `Touched ${relative(g.lastTouchedAt)}` : "Not started"}</StatusDot>
                  {quiet && g.lastTouchedAt && <span className="text-xs text-muted-foreground">Gone quiet</span>}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <ErrorNote error={setStatus.error} />

      {other.length > 0 && (
        <Card className="mt-6 pb-2">
          <CardTitle description="Reactivate one to bring it back into planning.">Paused & finished</CardTitle>
          <ul className="-mx-5 divide-y divide-border/60 border-t">
            {other.map((g) => (
              <li key={g.id} className="group flex min-h-11 items-center gap-3 px-5 py-2 transition-colors hover:bg-muted/50">
                <span className={cn("min-w-0 flex-1 truncate text-sm", g.status === "done" ? "text-muted-foreground" : "text-foreground")}>{g.title}</span>
                <span className="hidden text-xs text-muted-foreground sm:inline">{HORIZON_LABEL[g.horizon]}</span>
                <Badge tone={g.status === "done" ? "good" : "neutral"}>
                  {g.status === "done" ? <CheckCircle2 /> : g.status === "paused" ? <Pause /> : null}
                  {STATUS_LABEL[g.status]}
                </Badge>
                <Button size="sm" variant="ghost" className="h-7 text-muted-foreground" onClick={() => setStatus.mutate({ id: g.id, status: "active" })} title="Reactivate">
                  {g.status === "paused" ? <Play className="size-3.5" /> : <RotateCcw className="size-3.5" />} Reactivate
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Habits />
    </>
  );
}
