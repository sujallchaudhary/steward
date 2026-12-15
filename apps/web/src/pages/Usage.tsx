import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Table2, XCircle } from "lucide-react";
import { useState } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, PageHeader, Spinner } from "../components/ui.tsx";
import { type ToolCall, type UsageRow, api } from "../lib/api.ts";
import { usd } from "../lib/format.ts";

/** Fixed slot order (dataviz reference palette): color follows the route, never its rank. */
const ROUTES = [
  { key: "chat", label: "Chat", color: "var(--series-1)" },
  { key: "morning_brief", label: "Morning brief", color: "var(--series-2)" },
  { key: "evening_checkout", label: "Check-out", color: "var(--series-3)" },
  { key: "observer", label: "Observer", color: "var(--series-4)" },
  { key: "decide", label: "Decisions", color: "var(--series-5)" },
  { key: "other", label: "Other", color: "var(--series-other)" },
] as const;
type RouteKey = (typeof ROUTES)[number]["key"];
const routeKey = (r: string): RouteKey => (ROUTES.some((x) => x.key === r) ? (r as RouteKey) : "other");

function lastDays(n: number): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(new Date(Date.now() - i * 86_400_000).toLocaleDateString("en-CA"));
  return out;
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card className="p-4">
      <p className="text-xs text-stone-500 dark:text-stone-400">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums tracking-tight">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{sub}</p>}
    </Card>
  );
}

function SpendTooltip({ active, payload, label }: { active?: boolean; payload?: Array<{ dataKey: string; value: number }>; label?: string }) {
  if (!active || !payload?.length) return null;
  const total = payload.reduce((s, p) => s + (p.value || 0), 0);
  return (
    <div className="rounded-lg bg-white px-3 py-2 text-xs shadow-lg ring-1 ring-stone-200 dark:bg-stone-900 dark:ring-stone-700">
      <p className="mb-1 font-medium">{label} · {usd(total)}</p>
      {ROUTES.filter((r) => payload.some((p) => p.dataKey === r.key && p.value > 0)).map((r) => (
        <p key={r.key} className="flex items-center gap-2 text-stone-600 dark:text-stone-300">
          <span className="size-2.5 rounded-sm" style={{ background: r.color }} />
          {r.label}
          <span className="ml-auto tabular-nums">{usd(payload.find((p) => p.dataKey === r.key)?.value ?? 0)}</span>
        </p>
      ))}
    </div>
  );
}

export function Usage() {
  const usage = useQuery({ queryKey: ["usage"], queryFn: () => api.get<{ rows: UsageRow[]; budget: { daily: number; proactive: number } }>("/api/usage?days=14") });
  const audit = useQuery({ queryKey: ["audit"], queryFn: () => api.get<ToolCall[]>("/api/audit?limit=100") });
  const [table, setTable] = useState(false);

  if (usage.isLoading) return <Spinner />;
  if (usage.error || !usage.data) return <ErrorNote error={usage.error} />;
  const { rows, budget } = usage.data;
  const days = lastDays(14);
  const data = days.map((day) => {
    const point: Record<string, number | string> = { day: day.slice(5) };
    for (const r of ROUTES) point[r.key] = 0;
    for (const row of rows.filter((x) => x.day === day)) point[routeKey(row.route)] = (point[routeKey(row.route)] as number) + row.costUsd;
    return point;
  });
  const present = ROUTES.filter((r) => data.some((d) => (d[r.key] as number) > 0));
  const today = rows.filter((r) => r.day === days.at(-1));
  const todaySpend = today.reduce((s, r) => s + r.costUsd, 0);
  const todayRequests = today.reduce((s, r) => s + r.requests, 0);
  const proactiveToday = today.filter((r) => r.route !== "chat").reduce((s, r) => s + r.costUsd, 0);
  const inTok = rows.reduce((s, r) => s + r.inputTokens + r.cacheReadTokens, 0);
  const cacheShare = inTok ? rows.reduce((s, r) => s + r.cacheReadTokens, 0) / inTok : 0;
  const total = rows.reduce((s, r) => s + r.costUsd, 0);

  return (
    <>
      <PageHeader title="Usage & audit" subtitle="What Steward costs to run, and every action it took on your data." />
      <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Spend today" value={usd(todaySpend)} sub={`of ${usd(budget.daily)} daily cap`} />
        <Stat label="Background work today" value={usd(proactiveToday)} sub={`of ${usd(budget.proactive)} proactive allowance`} />
        <Stat label="Requests today" value={String(todayRequests)} />
        <Stat label="Prompt cache hits (14 days)" value={`${Math.round(cacheShare * 100)}%`} sub={`${usd(total)} total over 14 days`} />
      </div>

      <Card className="viz-root mb-5">
        <CardTitle action={<Button size="sm" variant="ghost" onClick={() => setTable(!table)}><Table2 className="size-3.5" />{table ? "Chart" : "Table"}</Button>}>
          Daily AI spend by job (last 14 days)
        </CardTitle>
        {present.length === 0 ? (
          <Empty>No AI usage recorded yet.</Empty>
        ) : table ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm tabular-nums">
              <thead>
                <tr className="text-left text-xs text-stone-500">
                  <th className="py-1.5 pr-3 font-medium">Day</th>
                  {present.map((r) => <th key={r.key} className="py-1.5 pr-3 text-right font-medium">{r.label}</th>)}
                  <th className="py-1.5 text-right font-medium">Total</th>
                </tr>
              </thead>
              <tbody>
                {data.map((d) => (
                  <tr key={d.day as string} className="border-t border-stone-100 dark:border-stone-800">
                    <td className="py-1.5 pr-3">{d.day}</td>
                    {present.map((r) => <td key={r.key} className="py-1.5 pr-3 text-right">{usd(d[r.key] as number)}</td>)}
                    <td className="py-1.5 text-right font-medium">{usd(present.reduce((s, r) => s + (d[r.key] as number), 0))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <>
            <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs" style={{ color: "var(--text-secondary)" }}>
              {present.map((r) => (
                <span key={r.key} className="flex items-center gap-1.5">
                  <span className="size-2.5 rounded-sm" style={{ background: r.color }} />
                  {r.label}
                </span>
              ))}
              <span className="flex items-center gap-1.5">
                <span className="w-4 border-t-2 border-dashed" style={{ borderColor: "var(--text-secondary)" }} />
                Daily cap
              </span>
            </div>
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barCategoryGap="28%">
                  <CartesianGrid vertical={false} stroke="var(--grid)" />
                  <XAxis dataKey="day" tickLine={false} axisLine={false} tick={{ fill: "var(--text-secondary)", fontSize: 11 }} />
                  <YAxis tickLine={false} axisLine={false} width={44} tick={{ fill: "var(--text-secondary)", fontSize: 11 }} tickFormatter={(v: number) => `$${v.toFixed(2)}`} />
                  <Tooltip cursor={{ fill: "var(--grid)", opacity: 0.5 }} content={<SpendTooltip />} />
                  <ReferenceLine y={budget.daily} stroke="var(--text-secondary)" strokeDasharray="4 4" />
                  {present.map((r, i) => (
                    <Bar
                      key={r.key}
                      dataKey={r.key}
                      stackId="spend"
                      fill={r.color}
                      stroke="var(--surface-1)"
                      strokeWidth={2}
                      radius={i === present.length - 1 ? [4, 4, 0, 0] : 0}
                      isAnimationActive={false}
                    />
                  ))}
                </BarChart>
              </ResponsiveContainer>
            </div>
          </>
        )}
      </Card>

      <Card className="p-0">
        <div className="px-5 pt-5">
          <CardTitle>Audit log: every action the agent took</CardTitle>
        </div>
        {audit.isLoading ? (
          <Spinner />
        ) : !audit.data?.length ? (
          <Empty>No actions yet.</Empty>
        ) : (
          <ul className="divide-y divide-stone-100 dark:divide-stone-800">
            {audit.data.map((c) => (
              <li key={c.id} className="flex items-start gap-3 px-5 py-2.5 text-sm">
                {c.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" /> : <XCircle className="mt-0.5 size-4 shrink-0 text-red-500" />}
                <div className="min-w-0 flex-1">
                  <p>
                    <Badge className="mr-2 font-mono">{c.tool}</Badge>
                    <span className="text-stone-600 dark:text-stone-300">{c.result.slice(0, 200)}</span>
                  </p>
                </div>
                <span className="shrink-0 text-xs text-stone-400">{new Date(c.createdAt).toLocaleString()}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
