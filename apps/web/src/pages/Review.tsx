import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronLeft, ChevronRight, Lightbulb, Plus, Sparkles, Table2, Target, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { KIND_COLOR, KIND_LABEL } from "../components/DayStrip.tsx";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, PageHeader, Spinner } from "../components/ui.tsx";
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
  deadline_risk: "Deadline risks",
};

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card className="p-4">
      <p className="text-xs text-stone-500 dark:text-stone-400">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums tracking-tight">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{sub}</p>}
    </Card>
  );
}

function DaysChart({ r }: { r: ReviewResponse }) {
  const [table, setTable] = useState(false);
  const data = r.days.map((day) => {
    const d = r.metrics.days.find((x) => x.day === day);
    return { day: weekday(day), productive: d?.productive ?? 0, neutral: d?.neutral ?? 0, leisure: d?.leisure ?? 0, pri: d ? `${d.prioritiesDone}/${d.plannedPriorities}` : "–" };
  });
  const kinds = ["productive", "neutral", "leisure"] as const;
  return (
    <Card className="viz-root">
      <CardTitle action={<Button size="sm" variant="ghost" onClick={() => setTable(!table)}><Table2 className="size-3.5" />{table ? "Chart" : "Table"}</Button>}>
        Tracked time per day
      </CardTitle>
      {table ? (
        <table className="w-full text-sm tabular-nums">
          <thead>
            <tr className="text-left text-xs text-stone-500">
              <th className="py-1 font-medium">Day</th>
              {kinds.map((k) => <th key={k} className="py-1 text-right font-medium">{KIND_LABEL[k]}</th>)}
              <th className="py-1 text-right font-medium">Priorities</th>
            </tr>
          </thead>
          <tbody>
            {data.map((d) => (
              <tr key={d.day} className="border-t border-stone-100 dark:border-stone-800">
                <td className="py-1">{d.day}</td>
                {kinds.map((k) => <td key={k} className="py-1 text-right">{h(d[k])}</td>)}
                <td className="py-1 text-right">{d.pri}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <>
          <div className="mb-2 flex gap-4 text-xs" style={{ color: "var(--text-secondary)" }}>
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
                <XAxis dataKey="day" tickLine={false} axisLine={false} tick={{ fill: "var(--text-secondary)", fontSize: 11 }} />
                <YAxis tickLine={false} axisLine={false} width={40} tick={{ fill: "var(--text-secondary)", fontSize: 11 }} tickFormatter={(v: number) => `${Math.round(v / 60)}h`} />
                <Tooltip
                  cursor={{ fill: "var(--grid)", opacity: 0.5 }}
                  formatter={(v, name) => [h(Number(v)), KIND_LABEL[name as keyof typeof KIND_LABEL] ?? String(name)]}
                  contentStyle={{ borderRadius: 8, fontSize: 12 }}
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
      <CardTitle icon={<Target className="size-4 text-accent" />} action={plan && <Badge tone={plan.accepted ? "good" : "warn"}>{plan.accepted ? "agreed" : "proposed"}</Badge>}>
        {title}
      </CardTitle>
      <ol className="space-y-2">
        {items.map((t, i) => (
          <li key={i} className="flex items-center gap-2">
            <span className="grid size-6 shrink-0 place-items-center rounded-full bg-accent-soft text-xs font-semibold text-amber-900 dark:bg-amber-950 dark:text-amber-200">{i + 1}</span>
            <Input value={t} onChange={(e) => setItems(items.map((x, j) => (j === i ? e.target.value : x)))} />
            <button onClick={() => setItems(items.filter((_, j) => j !== i))} className="text-stone-300 hover:text-red-500" aria-label="Remove"><X className="size-4" /></button>
          </li>
        ))}
      </ol>
      {items.length === 0 && <Empty>No priorities yet. The Sunday review proposes them, or add your own.</Empty>}
      <div className="mt-3 flex gap-2">
        {items.length < 3 && <Button size="sm" variant="ghost" onClick={() => setItems([...items, ""])}><Plus className="size-3.5" /> Add</Button>}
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
    <div className="space-y-3 text-sm">
      {main!.split("\n").filter((l) => l.trim()).map((l, i) =>
        /^\*\*(.+)\*\*$/.test(l.trim()) ? (
          <h3 key={i} className="pt-2 font-semibold">{l.replace(/\*\*/g, "")}</h3>
        ) : (
          <p key={i} className="whitespace-pre-wrap text-stone-700 dark:text-stone-300">{l.replace(/^- /, "• ")}</p>
        ),
      )}
      {data && (
        <details className="text-xs text-stone-500">
          <summary className="cursor-pointer">The numbers behind it</summary>
          <pre className="mt-2 overflow-x-auto whitespace-pre-wrap rounded-lg bg-stone-50 p-3 dark:bg-stone-900">{data.replace(/```/g, "").trim()}</pre>
        </details>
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
  const maxHour = Math.max(1, ...m.leisureByHour);

  return (
    <>
      <PageHeader
        title="Weekly review"
        subtitle="Where the week went, what held, what slipped, and what next week is for."
        actions={
          <div className="flex items-center gap-1">
            <Button size="sm" variant="ghost" onClick={() => setWeek(shift(r.weekStart, -7))} aria-label="Previous week"><ChevronLeft className="size-4" /></Button>
            <span className="min-w-36 text-center text-sm font-medium">{range(r.weekStart)}</span>
            <Button size="sm" variant="ghost" onClick={() => setWeek(shift(r.weekStart, 7))} disabled={isCurrent} aria-label="Next week"><ChevronRight className="size-4" /></Button>
            <Button size="sm" className="ml-2" onClick={() => run.mutate()} loading={run.isPending}><Sparkles className="size-3.5" /> Run review now</Button>
          </div>
        }
      />
      {run.data && <p className="-mt-3 mb-4 text-xs text-stone-500">Review: {run.data.result} (also sent to Telegram)</p>}

      <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Stat label="Tracked" value={h(m.totals.tracked)} sub={`${h(m.totals.productive)} productive`} />
        <Stat label="Leisure, unplanned" value={h(m.totals.unplannedLeisure)} sub={`${h(m.totals.intentionalLeisure)} in declared breaks`} />
        <Stat label="Daily priorities done" value={`${m.plans.prioritiesDone}/${m.plans.priorities}`} sub={`${m.plans.daysPlanned} days planned`} />
        <Stat label="Promises" value={`${m.commitments.keptOnTime} on time`} sub={`${m.commitments.late} late · ${m.commitments.missed.length} missed`} />
        <Stat label="Learning" value={`${m.learning.finished.length} finished`} sub={`${h(m.learning.learningMinutes)} tracked`} />
      </div>

      <div className="mb-5 grid gap-5 lg:grid-cols-3">
        <div className="lg:col-span-2"><DaysChart r={r} /></div>
        <Priorities ws={shift(r.weekStart, 7)} plan={r.plans.nextWeek} title="Next week's priorities" />
      </div>

      <div className="mb-5 grid gap-5 lg:grid-cols-2">
        <Card>
          <CardTitle icon={<Target className="size-4 text-accent" />}>Goals: focus time this week</CardTitle>
          {m.goals.length === 0 ? (
            <Empty>No active goals.</Empty>
          ) : (
            <ul className="space-y-3">
              {m.goals.map((g) => {
                const pct = g.weeklyTargetMin ? Math.min(1, g.focusMinutes / g.weeklyTargetMin) : null;
                return (
                  <li key={g.id}>
                    <div className="mb-1 flex justify-between gap-2 text-sm">
                      <span>{g.title}</span>
                      <span className="tabular-nums text-stone-500">{h(g.focusMinutes)}{g.weeklyTargetMin ? ` / ${h(g.weeklyTargetMin)}` : ""}</span>
                    </div>
                    {pct !== null && (
                      <div className="h-2 rounded-full bg-stone-100 dark:bg-stone-800">
                        <div className="h-2 rounded-full bg-accent" style={{ width: `${pct * 100}%` }} />
                      </div>
                    )}
                    <p className="mt-1 text-xs text-stone-500">{g.tasksDone} tasks · {g.learningDone} learning items</p>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="mt-3 text-xs text-stone-400">Focus time counts when you start focus from a task, goal or learning item.</p>
        </Card>

        <Card>
          <CardTitle icon={<Lightbulb className="size-4 text-violet-500" />}>Patterns</CardTitle>
          {r.insights.length === 0 ? (
            <Empty>The weekly review proposes patterns once there's enough data.</Empty>
          ) : (
            <ul className="space-y-3">
              {r.insights.map((i) => (
                <li key={i.id} className="rounded-xl bg-stone-50 p-3 text-sm dark:bg-stone-900">
                  <div className="flex items-start gap-2">
                    <p className="flex-1">{i.text}</p>
                    <Badge tone={i.status === "confirmed" ? "good" : "warn"}>{i.status === "confirmed" ? "confirmed" : "is this true?"}</Badge>
                  </div>
                  {i.evidence && <p className="mt-1 text-xs text-stone-500">{i.evidence}</p>}
                  <div className="mt-2 flex gap-2">
                    {i.status === "proposed" ? (
                      <>
                        <Button size="sm" onClick={() => insight.mutate({ id: i.id, action: "confirm" })}>👍 True</Button>
                        <Button size="sm" variant="ghost" onClick={() => insight.mutate({ id: i.id, action: "reject" })}>Not really</Button>
                      </>
                    ) : (
                      <Button size="sm" variant="ghost" onClick={() => insight.mutate({ id: i.id, action: "retire" })}>No longer true</Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs text-stone-400">Confirmed patterns become part of what Steward always knows about you.</p>
        </Card>
      </div>

      <div className="mb-5 grid gap-5 lg:grid-cols-2">
        <Card className="viz-root">
          <CardTitle>When unplanned leisure happens</CardTitle>
          <div className="flex h-24 items-end gap-0.5">
            {m.leisureByHour.map((v, hour) => (
              <div key={hour} className="flex-1" title={`${String(hour).padStart(2, "0")}:00 · ${h(v)}`}>
                <div className="rounded-t-sm" style={{ height: `${(v / maxHour) * 88}px`, background: v ? KIND_COLOR.leisure : "transparent" }} />
              </div>
            ))}
          </div>
          <div className="mt-1 flex justify-between text-[10px]" style={{ color: "var(--text-secondary)" }}>
            {["00", "06", "12", "18", "23"].map((x) => <span key={x}>{x}:00</span>)}
          </div>
          <p className="mt-2 text-xs text-stone-500">Summed over the week. Declared breaks are excluded.</p>
        </Card>

        <Card className="p-0">
          <div className="px-5 pt-5"><CardTitle>Which nudges helped</CardTitle></div>
          {m.nudges.length === 0 ? (
            <Empty>No nudges this week.</Empty>
          ) : (
            <table className="w-full text-sm tabular-nums">
              <thead>
                <tr className="text-left text-xs text-stone-500">
                  <th className="px-5 py-1.5 font-medium">Kind</th>
                  <th className="py-1.5 text-right font-medium">Sent</th>
                  <th className="py-1.5 text-right font-medium">Acted on</th>
                  <th className="py-1.5 text-right font-medium">Dismissed</th>
                  <th className="px-5 py-1.5 text-right font-medium">Muted</th>
                </tr>
              </thead>
              <tbody>
                {m.nudges.map((n) => (
                  <tr key={n.type} className="border-t border-stone-100 dark:border-stone-800">
                    <td className="px-5 py-2">{NUDGE_LABEL[n.type] ?? n.type}</td>
                    <td className="py-2 text-right">{n.sent}</td>
                    <td className="py-2 text-right">{Math.round(((n.accepted + n.snoozed) / n.sent) * 100)}%</td>
                    <td className="py-2 text-right">{n.dismissed + n.ignored}</td>
                    <td className="px-5 py-2 text-right">
                      <input
                        type="checkbox"
                        checked={muted.includes(n.type)}
                        onChange={(e) => mute.mutate(e.target.checked ? [...muted, n.type] : muted.filter((t) => t !== n.type))}
                        aria-label={`Mute ${n.type}`}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardTitle icon={<Sparkles className="size-4 text-accent" />}>Steward's review</CardTitle>
          {r.review ? <ReviewText md={r.review.contentMd} /> : <Empty>No review for this week yet. It runs on your review day, or press "Run review now".</Empty>}
        </Card>
        <div className="space-y-5">
          <Priorities ws={r.weekStart} plan={r.plans.thisWeek} title="This week's priorities" />
          <Card>
            <CardTitle>Past reviews</CardTitle>
            {r.history.length ? (
              <ul className="space-y-1 text-sm">
                {r.history.map((x) => (
                  <li key={x.id}>
                    <button className="hover:underline" onClick={() => setWeek(x.periodStart)}>Week of {range(x.periodStart)}</button>
                  </li>
                ))}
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
