import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, Check, ChevronLeft, ChevronRight, FileText, History, Lightbulb, MoreHorizontal, Play, Plus, Table2, Target, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button as UIButton } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Progress } from "@/components/ui/progress";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { KIND_COLOR, KIND_LABEL } from "../components/DayStrip.tsx";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, PageHeader, Spinner, cn } from "../components/ui.tsx";
import { type ReviewResponse, type SettingsResponse, type WeeklyPlan, api } from "../lib/api.ts";

const h = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`);
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const weekday = (day: string) => new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
const range = (ws: string) => {
  const f = (d: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${d}T12:00:00Z`));
  return `${f(ws)} – ${f(shift(ws, 6))}`;
};
const NUDGE_LABEL: Record<string, string> = {
  due_soon: "Coming due", follow_up: "Follow-ups", free_gap: "Free time", plan_slipping: "Plan slipping",
  goal_neglected: "Quiet goals", drift: "Drift check-ins", learning_stalled: "Stalled learning", heartbeat: "Reflective check-ins",
  deadline_risk: "Deadline risks", keep_in_touch: "Keep in touch", meeting_prep: "Meeting briefs", app_event: "App events",
};

/** Recharts tooltip styled like a popover (text in text inks; the swatch carries identity). */
const TOOLTIP_STYLE = {
  contentStyle: {
    background: "var(--popover)",
    border: "1px solid var(--border)",
    borderRadius: 6,
    boxShadow: "0 4px 12px oklch(0 0 0 / 0.08)",
    fontSize: 12,
    padding: "6px 10px",
    color: "var(--popover-foreground)",
  },
  labelStyle: { color: "var(--popover-foreground)", fontWeight: 500, marginBottom: 2 },
  itemStyle: { color: "var(--popover-foreground)", padding: 0 },
} as const;
const TICK = { fill: "var(--text-secondary)", fontSize: 11 };
/** Round y-axis ticks for a minute scale (0, 30m, 1h, 2h…), at most ~4 steps. */
function minuteTicks(max: number): number[] {
  const step = [15, 30, 60, 120, 180, 240, 360].find((s) => max / s <= 4) ?? 480;
  const top = Math.max(step, Math.ceil(max / step) * step);
  return Array.from({ length: top / step + 1 }, (_, i) => i * step);
}
const minuteTick = (v: number) => (v >= 60 && v % 60 === 0 ? `${v / 60}h` : v >= 60 ? `${+(v / 60).toFixed(1)}h` : `${v}m`);

/** Chart ⇄ table switch for a chart card. */
function ViewToggle({ table, onChange }: { table: boolean; onChange: (table: boolean) => void }) {
  return (
    <ToggleGroup type="single" variant="outline" size="sm" value={table ? "table" : "chart"} onValueChange={(v) => v && onChange(v === "table")} aria-label="View">
      <ToggleGroupItem value="chart" aria-label="Chart view" className="h-7 w-8 px-0">
        <BarChart3 className="size-3.5" />
      </ToggleGroupItem>
      <ToggleGroupItem value="table" aria-label="Table view" className="h-7 w-8 px-0">
        <Table2 className="size-3.5" />
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

/** Key figures in one hairline grid. */
function Figure({ label, value, sub }: { label: string; value: ReactNode; sub?: string }) {
  return (
    <div className="min-w-0 px-5 py-4">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="tabular mt-1 text-2xl font-semibold tracking-tight">{value}</p>
      {sub && <p className="mt-0.5 truncate text-xs text-muted-foreground">{sub}</p>}
    </div>
  );
}
const Of = ({ n, of }: { n: number; of: number }) => (
  <>
    {n}
    <span className="text-base font-normal text-muted-foreground"> / {of}</span>
  </>
);

function DaysChart({ r }: { r: ReviewResponse }) {
  const [table, setTable] = useState(false);
  const data = r.days.map((day) => {
    const d = r.metrics.days.find((x) => x.day === day);
    return { day: weekday(day), productive: d?.productive ?? 0, neutral: d?.neutral ?? 0, leisure: d?.leisure ?? 0, pri: d ? `${d.prioritiesDone}/${d.plannedPriorities}` : "–" };
  });
  const kinds = ["productive", "neutral", "leisure"] as const;
  const dayTicks = minuteTicks(Math.max(0, ...data.map((d) => d.productive + d.neutral + d.leisure)));
  return (
    <Card className="viz-root h-full">
      <CardTitle description="Tracked activity by category, stacked" action={<ViewToggle table={table} onChange={setTable} />}>
        Tracked time per day
      </CardTitle>
      {table ? (
        <Table className="tabular">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-8 text-xs">Day</TableHead>
              {kinds.map((k) => (
                <TableHead key={k} className="h-8 text-right text-xs">
                  {KIND_LABEL[k]}
                </TableHead>
              ))}
              <TableHead className="h-8 text-right text-xs">Priorities</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((d) => (
              <TableRow key={d.day}>
                <TableCell className="py-1.5 font-medium">{d.day}</TableCell>
                {kinds.map((k) => (
                  <TableCell key={k} className="py-1.5 text-right font-mono text-xs">
                    {h(d[k])}
                  </TableCell>
                ))}
                <TableCell className="py-1.5 text-right font-mono text-xs">{d.pri}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <>
          <div className="mb-3 flex gap-4 text-xs" style={{ color: "var(--text-secondary)" }}>
            {kinds.map((k) => (
              <span key={k} className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-sm" style={{ background: KIND_COLOR[k] }} />
                {KIND_LABEL[k]}
              </span>
            ))}
          </div>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} margin={{ top: 4, right: 4, left: 0, bottom: 0 }} barCategoryGap="30%">
                <CartesianGrid vertical={false} stroke="var(--grid)" />
                <XAxis dataKey="day" tickLine={false} axisLine={false} tick={TICK} />
                <YAxis tickLine={false} axisLine={false} width={40} tick={TICK} ticks={dayTicks} domain={[0, dayTicks.at(-1)!]} tickFormatter={minuteTick} />
                <Tooltip
                  cursor={{ fill: "var(--grid)", opacity: 0.6 }}
                  formatter={(v, name) => [h(Number(v)), KIND_LABEL[name as keyof typeof KIND_LABEL] ?? String(name)]}
                  {...TOOLTIP_STYLE}
                />
                {kinds.map((k, i) => (
                  <Bar key={k} dataKey={k} stackId="t" fill={KIND_COLOR[k]} stroke="var(--surface-1)" strokeWidth={2} radius={i === kinds.length - 1 ? [4, 4, 0, 0] : 0} isAnimationActive={false} />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </>
      )}
    </Card>
  );
}

/** One series (leisure minutes per hour of day): no legend, the title names it. */
function LeisureByHour({ hours }: { hours: number[] }) {
  const [table, setTable] = useState(false);
  const data = hours.map((v, hour) => ({ hour: `${String(hour).padStart(2, "0")}:00`, minutes: v }));
  const nonZero = data.filter((d) => d.minutes > 0);
  const yTicks = minuteTicks(Math.max(0, ...hours));
  return (
    <Card className="viz-root">
      <CardTitle description="Summed over the week. Declared breaks are excluded." action={<ViewToggle table={table} onChange={setTable} />}>
        When unplanned leisure happens
      </CardTitle>
      {table ? (
        nonZero.length === 0 ? (
          <Empty>No unplanned leisure tracked this week.</Empty>
        ) : (
          <Table className="tabular">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="h-8 text-xs">Hour</TableHead>
                <TableHead className="h-8 text-right text-xs">Leisure</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {nonZero.map((d) => (
                <TableRow key={d.hour}>
                  <TableCell className="py-1.5 font-mono text-xs">{d.hour}</TableCell>
                  <TableCell className="py-1.5 text-right font-mono text-xs">{h(d.minutes)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )
      ) : (
        <div className="h-40">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} margin={{ top: 4, right: 16, left: 0, bottom: 0 }} barCategoryGap={2}>
              <CartesianGrid vertical={false} stroke="var(--grid)" />
              <XAxis dataKey="hour" tickLine={false} axisLine={false} tick={TICK} ticks={["00:00", "06:00", "12:00", "18:00", "23:00"]} interval={0} />
              <YAxis tickLine={false} axisLine={false} width={40} tick={TICK} ticks={yTicks} domain={[0, yTicks.at(-1)!]} tickFormatter={minuteTick} />
              <Tooltip cursor={{ fill: "var(--grid)", opacity: 0.6 }} formatter={(v) => [h(Number(v)), "Leisure"]} {...TOOLTIP_STYLE} />
              <Bar dataKey="minutes" fill={KIND_COLOR.leisure} radius={[3, 3, 0, 0]} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </Card>
  );
}

function Priorities({ ws, plan, title }: { ws: string; plan: WeeklyPlan | null; title: string }) {
  const qc = useQueryClient();
  const [items, setItems] = useState<string[]>([]);
  useEffect(() => {
    setItems(plan?.priorities.map((p) => p.title) ?? []);
  }, [plan]);
  const save = useMutation({
    mutationFn: (accepted: boolean) =>
      api.put(`/api/weekly-plan/${ws}`, { priorities: items.filter((t) => t.trim()).map((t) => ({ title: t.trim(), ...(plan?.priorities.find((p) => p.title === t) ?? {}) })), accepted }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["review"] }),
  });
  return (
    <Card>
      <CardTitle
        icon={<Target />}
        description={plan ? (plan.accepted ? "Agreed. Daily plans lean on these." : "Proposed by the weekly review. Edit, then agree.") : "Up to three things that make the week a success."}
        action={plan && <Badge tone={plan.accepted ? "good" : "warn"}>{plan.accepted ? "Agreed" : "Proposed"}</Badge>}
      >
        {title}
      </CardTitle>
      {items.length > 0 ? (
        <ol className="space-y-2">
          {items.map((t, i) => (
            <li key={i} className="group flex items-center gap-2">
              <span className="tabular flex size-5 shrink-0 items-center justify-center rounded-md border bg-muted text-[11px] font-semibold text-muted-foreground">{i + 1}</span>
              <Input className="h-8 text-[13px]" value={t} placeholder="A priority for the week" aria-label={`Priority ${i + 1}`} onChange={(e) => setItems(items.map((x, j) => (j === i ? e.target.value : x)))} />
              <UIButton
                variant="ghost"
                size="icon-xs"
                onClick={() => setItems(items.filter((_, j) => j !== i))}
                className="text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-destructive focus-visible:opacity-100"
                aria-label="Remove"
              >
                <X />
              </UIButton>
            </li>
          ))}
        </ol>
      ) : (
        <Empty icon={<Target />}>No priorities yet. The Sunday review proposes them, or add your own.</Empty>
      )}
      <div className="mt-4 flex items-center gap-2 border-t pt-3">
        {items.length < 3 && (
          <Button size="sm" variant="ghost" className="-ml-2 text-muted-foreground" onClick={() => setItems([...items, ""])}>
            <Plus className="size-3.5" /> Add priority
          </Button>
        )}
        <Button size="sm" variant="primary" className="ml-auto" onClick={() => save.mutate(true)} loading={save.isPending} disabled={!items.some((t) => t.trim())}>
          <Check className="size-3.5" /> {plan?.accepted ? "Save" : "Agree"}
        </Button>
      </div>
      <ErrorNote error={save.error} />
    </Card>
  );
}

function ReviewText({ md }: { md: string }) {
  const [main, data] = md.split("**Data**");
  return (
    <div className="space-y-2 text-sm leading-relaxed">
      {main!
        .split("\n")
        .filter((l) => l.trim())
        .map((l, i) =>
          /^\*\*(.+)\*\*$/.test(l.trim()) ? (
            <h3 key={i} className="pt-3 text-[13px] font-semibold tracking-tight text-foreground first:pt-0">
              {l.replace(/\*\*/g, "")}
            </h3>
          ) : /^- /.test(l) ? (
            <p key={i} className="flex gap-2.5 pl-1 text-foreground/85">
              <span className="mt-[0.6em] size-1 shrink-0 rounded-full bg-muted-foreground/60" aria-hidden />
              <span className="whitespace-pre-wrap">{l.replace(/^- /, "")}</span>
            </p>
          ) : (
            <p key={i} className="whitespace-pre-wrap text-foreground/85">
              {l}
            </p>
          ),
        )}
      {data && (
        <Collapsible className="pt-3">
          <CollapsibleTrigger className="group/c inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
            <ChevronRight className="size-3.5 transition-transform group-data-[state=open]/c:rotate-90" />
            The numbers behind it
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="mt-2 overflow-x-auto rounded-md border bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">{data.replace(/```/g, "").trim()}</pre>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

export function Review() {
  const qc = useQueryClient();
  const [week, setWeek] = useState<string | null>(null);
  const { data: r, isLoading, error } = useQuery({ queryKey: ["review", week], queryFn: () => api.get<ReviewResponse>(`/api/review${week ? `?week=${week}` : ""}`) });
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api.get<SettingsResponse>("/api/settings") });
  const run = useMutation({ mutationFn: () => api.post<{ result: string }>("/api/rituals/weekly/run"), onSuccess: () => qc.invalidateQueries() });
  const insight = useMutation({ mutationFn: (v: { id: string; action: "confirm" | "reject" | "retire" }) => api.patch(`/api/insights/${v.id}`, { action: v.action }), onSuccess: () => qc.invalidateQueries({ queryKey: ["review"] }) });
  const mute = useMutation({
    mutationFn: (types: string[]) => api.patch("/api/settings", { settings: { mutedNudgeTypes: types } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["settings"] }),
  });

  if (isLoading) return <Spinner />;
  if (error || !r) return <ErrorNote error={error} />;
  const m = r.metrics;
  const muted = settings.data?.settings.mutedNudgeTypes ?? [];
  const today = new Date().toLocaleDateString("en-CA");
  const isCurrent = shift(r.weekStart, 7) > today;

  return (
    <>
      <PageHeader
        title="Weekly review"
        subtitle="Where the week went, what held, what slipped, and what next week is for."
        actions={
          <>
            <div className="flex items-center rounded-md border bg-background shadow-xs dark:bg-input/30">
              <UIButton variant="ghost" size="icon-sm" className="rounded-r-none" onClick={() => setWeek(shift(r.weekStart, -7))} aria-label="Previous week">
                <ChevronLeft />
              </UIButton>
              <span className="tabular flex h-8 min-w-36 items-center justify-center border-x px-3 text-[13px] font-medium">
                {range(r.weekStart)}
                {isCurrent && <span className="ml-2 size-1.5 rounded-full bg-brand" title="This week" />}
              </span>
              <UIButton variant="ghost" size="icon-sm" className="rounded-l-none" onClick={() => setWeek(shift(r.weekStart, 7))} disabled={isCurrent} aria-label="Next week">
                <ChevronRight />
              </UIButton>
            </div>
            <Button size="sm" variant="secondary" onClick={() => run.mutate()} loading={run.isPending}>
              {!run.isPending && <Play className="size-3.5" />} Run review now
            </Button>
          </>
        }
      />
      {run.data && <p className="-mt-3 mb-4 text-xs text-muted-foreground">Review: {run.data.result} (also sent to Telegram)</p>}

      <div className="mb-6 grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border shadow-xs md:grid-cols-3 lg:grid-cols-5 [&>*]:bg-card">
        <Figure label="Tracked" value={h(m.totals.tracked)} sub={`${h(m.totals.productive)} productive`} />
        <Figure label="Leisure, unplanned" value={h(m.totals.unplannedLeisure)} sub={`${h(m.totals.intentionalLeisure)} in declared breaks`} />
        <Figure label="Daily priorities done" value={<Of n={m.plans.prioritiesDone} of={m.plans.priorities} />} sub={`${m.plans.daysPlanned} days planned`} />
        <Figure label="Promises kept on time" value={m.commitments.keptOnTime} sub={`${m.commitments.late} late · ${m.commitments.missed.length} missed`} />
        <Figure label="Learning items finished" value={m.learning.finished.length} sub={`${h(m.learning.learningMinutes)} tracked`} />
      </div>

      <div className="mb-6 grid gap-6 lg:grid-cols-3">
        <div className="min-w-0 lg:col-span-2">
          <DaysChart r={r} />
        </div>
        <Priorities ws={shift(r.weekStart, 7)} plan={r.plans.nextWeek} title="Next week's priorities" />
      </div>

      <div className="mb-6 grid items-start gap-6 lg:grid-cols-2">
        <div className="min-w-0 space-y-6">
          <Card>
            <CardTitle icon={<Target />} description="Counts when you start focus from a task, goal or learning item.">
              Goals: focus time this week
            </CardTitle>
            {m.goals.length === 0 ? (
              <Empty icon={<Target />}>No active goals.</Empty>
            ) : (
              <ul className="divide-y divide-border/60">
                {m.goals.map((g) => {
                  const pct = g.weeklyTargetMin ? Math.min(1, g.focusMinutes / g.weeklyTargetMin) : null;
                  return (
                    <li key={g.id} className="py-3 first:pt-0 last:pb-0">
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="min-w-0 truncate text-sm font-medium">{g.title}</span>
                        <span className="tabular shrink-0 font-mono text-xs text-muted-foreground">
                          <span className="text-foreground">{h(g.focusMinutes)}</span>
                          {g.weeklyTargetMin ? ` / ${h(g.weeklyTargetMin)}` : ""}
                        </span>
                      </div>
                      {pct !== null && <Progress value={pct * 100} className="mt-2 h-1.5 bg-muted [&>*]:bg-brand" aria-label={`${g.title}: share of weekly target`} />}
                      <p className="mt-1.5 text-xs text-muted-foreground">
                        {g.tasksDone} tasks · {g.learningDone} learning items
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          <LeisureByHour hours={m.leisureByHour} />
        </div>
        <div className="min-w-0 space-y-6">
          <Card>
            <CardTitle icon={<Lightbulb />} description="Confirmed patterns become part of what Steward always knows about you.">
              Patterns
            </CardTitle>
            {r.insights.length === 0 ? (
              <Empty icon={<Lightbulb />}>The weekly review proposes patterns once there's enough data.</Empty>
            ) : (
              <ul className="divide-y divide-border/60">
                {r.insights.map((i) => (
                  <li key={i.id} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex items-start gap-3">
                      <p className="flex-1 text-sm">{i.text}</p>
                      <Badge tone={i.status === "confirmed" ? "good" : "warn"}>{i.status === "confirmed" ? "Confirmed" : "Is this true?"}</Badge>
                      {i.status !== "proposed" && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <UIButton variant="ghost" size="icon-xs" className="-my-0.5 text-muted-foreground" aria-label="Pattern actions">
                              <MoreHorizontal />
                            </UIButton>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-44">
                            <DropdownMenuItem onSelect={() => insight.mutate({ id: i.id, action: "retire" })}>
                              <X /> No longer true
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </div>
                    {i.evidence && <p className="mt-1 text-xs text-muted-foreground">{i.evidence}</p>}
                    {i.status === "proposed" && (
                      <div className="mt-2 flex gap-1.5">
                        <Button size="sm" className="h-7 text-xs" onClick={() => insight.mutate({ id: i.id, action: "confirm" })}>
                          <Check className="size-3.5" /> True
                        </Button>
                        <Button size="sm" variant="ghost" className="h-7 text-xs text-muted-foreground" onClick={() => insight.mutate({ id: i.id, action: "reject" })}>
                          Not really
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card className="pb-0">
            <CardTitle description="Acted on = accepted or snoozed. Mute a kind to stop it.">Which nudges helped</CardTitle>
            {m.nudges.length === 0 ? (
              <Empty>No nudges this week.</Empty>
            ) : (
              <div className="-mx-5 border-t">
                <Table className="tabular">
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="h-8 pl-5 text-xs">Kind</TableHead>
                      <TableHead className="h-8 text-right text-xs">Sent</TableHead>
                      <TableHead className="h-8 text-right text-xs">Acted on</TableHead>
                      <TableHead className="h-8 text-right text-xs">Dismissed</TableHead>
                      <TableHead className="h-8 pr-5 text-right text-xs">Muted</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {m.nudges.map((n) => {
                      const isMuted = muted.includes(n.type);
                      return (
                        <TableRow key={n.type}>
                          <TableCell className={cn("py-2 pl-5", isMuted && "text-muted-foreground")}>{NUDGE_LABEL[n.type] ?? n.type}</TableCell>
                          <TableCell className="py-2 text-right font-mono text-xs">{n.sent}</TableCell>
                          <TableCell className="py-2 text-right font-mono text-xs">{Math.round(((n.accepted + n.snoozed) / n.sent) * 100)}%</TableCell>
                          <TableCell className="py-2 text-right font-mono text-xs">{n.dismissed + n.ignored}</TableCell>
                          <TableCell className="py-2 pr-5 text-right">
                            <Checkbox
                              className="align-middle"
                              checked={isMuted}
                              onCheckedChange={(c) => mute.mutate(c === true ? [...muted, n.type] : muted.filter((t) => t !== n.type))}
                              aria-label={`Mute ${n.type}`}
                            />
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </Card>
        </div>
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardTitle icon={<FileText />} action={r.review && <Badge>Week of {range(r.weekStart)}</Badge>}>
            Steward's review
          </CardTitle>
          {r.review ? <ReviewText md={r.review.contentMd} /> : <Empty icon={<FileText />}>No review for this week yet. It runs on your review day, or press "Run review now".</Empty>}
        </Card>
        <div className="min-w-0 space-y-6">
          <Priorities ws={r.weekStart} plan={r.plans.thisWeek} title="This week's priorities" />
          <Card className="pb-2">
            <CardTitle icon={<History />}>Past reviews</CardTitle>
            {r.history.length ? (
              <ul className="-mx-5 divide-y divide-border/60 border-t">
                {r.history.map((x) => {
                  const current = x.periodStart === r.weekStart;
                  return (
                    <li key={x.id}>
                      <button
                        className={cn("flex w-full items-center justify-between gap-3 px-5 py-2 text-left text-sm transition-colors hover:bg-muted/50", current && "bg-muted/40")}
                        onClick={() => setWeek(x.periodStart)}
                        aria-current={current || undefined}
                      >
                        <span className={cn("tabular", current ? "font-medium text-foreground" : "text-muted-foreground")}>Week of {range(x.periodStart)}</span>
                        {current ? <span className="size-1.5 rounded-full bg-brand" aria-hidden /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <Empty>None yet.</Empty>
            )}
          </Card>
        </div>
      </div>
      <ErrorNote error={insight.error ?? mute.error ?? run.error} />
    </>
  );
}
