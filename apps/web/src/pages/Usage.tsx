import { useQuery } from "@tanstack/react-query";
import { ArrowDownRight, ArrowUpRight, BarChart3, Table2, ThumbsDown, ThumbsUp } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Progress } from "@/components/ui/progress";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { PlanUsageNote } from "../components/models/ChatGpt.tsx";
import { Card, CardTitle, Empty, ErrorNote, PageHeader, Spinner, StatusDot, cn } from "../components/ui.tsx";
import { type ToolCall, type TraceDay, type TraceModelDay, type TraceStats, type TraceWindow, type UsageRow, api } from "../lib/api.ts";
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

const dayFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const dayLabel = (day: string) => dayFmt.format(new Date(`${day}T12:00:00Z`));
const stampFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n));
const perMessage = (n: number) => (n > 0 && n < 0.001 ? "<$0.001" : `$${n.toFixed(3)}`);
const pct = (n: number) => `${Math.round(n * 100)}%`;

/* ------------------------------------------------------------------ shared chart pieces */

const AXIS_TICK = { fill: "var(--text-secondary)", fontSize: 11 };
const CURSOR = { fill: "var(--grid)", opacity: 0.6, stroke: "none" };

/** Chart / table switch for a card header. */
function ViewToggle({ table, onChange }: { table: boolean; onChange: (table: boolean) => void }) {
  return (
    <ToggleGroup
      type="single"
      variant="outline"
      size="sm"
      value={table ? "table" : "chart"}
      onValueChange={(v) => v && onChange(v === "table")}
      aria-label="View"
    >
      <ToggleGroupItem value="chart" aria-label="Chart view" className="h-7 px-2">
        <BarChart3 className="size-3.5" />
      </ToggleGroupItem>
      <ToggleGroupItem value="table" aria-label="Table view" className="h-7 px-2">
        <Table2 className="size-3.5" />
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

function Swatch({ color, dashed }: { color: string; dashed?: boolean }) {
  return dashed ? (
    <span className="w-3 border-t-[1.5px] border-dashed" style={{ borderColor: color }} />
  ) : (
    <span className="size-2 shrink-0 rounded-[2px]" style={{ background: color }} />
  );
}

/** Legend row above a chart; each entry can carry a value (Vercel-style). */
function Legend({ items, note }: { items: Array<{ key: string; label: string; color: string; value?: string; dashed?: boolean }>; note?: ReactNode }) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
      {items.map((i) => (
        <span key={i.key} className="flex items-center gap-1.5 text-muted-foreground">
          <Swatch color={i.color} dashed={i.dashed} />
          {i.label}
          {i.value && <span className="tabular font-mono font-medium text-foreground">{i.value}</span>}
        </span>
      ))}
      {note && <span className="ml-auto text-muted-foreground">{note}</span>}
    </div>
  );
}

/** Tooltip shell matching the popover surface. */
function TipShell({ title, children, footer }: { title: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="min-w-44 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
      <p className="mb-1.5 font-medium">{title}</p>
      <div className="space-y-1">{children}</div>
      {footer && <div className="mt-1.5 flex items-center justify-between gap-4 border-t pt-1.5 font-medium">{footer}</div>}
    </div>
  );
}
function TipRow({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <p className="flex items-center gap-2 text-muted-foreground">
      <Swatch color={color} />
      {label}
      <span className="tabular ml-auto pl-4 font-mono text-foreground">{value}</span>
    </p>
  );
}

/** A figure in a hairline strip: label, value, sub line. */
function Figure({ label, value, sub, children, className }: { label: ReactNode; value: ReactNode; sub?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0 px-5 py-4", className)}>
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <div className="tabular mt-1 text-2xl font-semibold tracking-tight text-foreground">{value}</div>
      {sub && <p className="mt-0.5 truncate text-xs text-muted-foreground">{sub}</p>}
      {children}
    </div>
  );
}
const STRIP = "grid gap-px overflow-hidden bg-border [&>*]:bg-card";

function Of({ children }: { children: ReactNode }) {
  return <span className="text-base font-normal text-muted-foreground"> / {children}</span>;
}

/** Share of a limit, as a thin meter that turns amber then red near the limit. */
function Meter({ used, limit, label }: { used: number; limit: number; label: string }) {
  const share = limit > 0 ? Math.min(1, used / limit) : 0;
  return (
    <div className="mt-3 flex items-center gap-2">
      <Progress
        value={share * 100}
        aria-label={label}
        className={cn("h-1 bg-muted", share >= 0.9 ? "[&>*]:bg-danger" : share >= 0.75 ? "[&>*]:bg-warning" : "[&>*]:bg-foreground")}
      />
      <span className="tabular w-9 shrink-0 text-right font-mono text-[11px] text-muted-foreground">{pct(share)}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ daily spend */

type SpendPoint = { day: string; label: string } & Record<RouteKey, number>;

function SpendTooltip({ active, payload, label }: { active?: boolean; payload?: Array<{ dataKey: string; value: number }>; label?: string }) {
  if (!active || !payload?.length) return null;
  const total = payload.reduce((s, p) => s + (p.value || 0), 0);
  const shown = ROUTES.filter((r) => payload.some((p) => p.dataKey === r.key && p.value > 0));
  return (
    <TipShell title={label} footer={<><span>Total</span><span className="tabular font-mono">{usd(total)}</span></>}>
      {shown.length ? (
        shown.map((r) => <TipRow key={r.key} color={r.color} label={r.label} value={usd(payload.find((p) => p.dataKey === r.key)?.value ?? 0)} />)
      ) : (
        <p className="text-muted-foreground">No spend</p>
      )}
    </TipShell>
  );
}

function SpendCard({ rows, days, cap }: { rows: UsageRow[]; days: string[]; cap: number }) {
  const [table, setTable] = useState(false);
  const data: SpendPoint[] = days.map((day) => {
    const point = { day, label: dayLabel(day) } as SpendPoint;
    for (const r of ROUTES) point[r.key] = 0;
    for (const row of rows.filter((x) => x.day === day)) point[routeKey(row.route)] += row.costUsd;
    return point;
  });
  const present = ROUTES.filter((r) => data.some((d) => d[r.key] > 0));
  const sum = (k: RouteKey) => data.reduce((s, d) => s + d[k], 0);
  const dayTotal = (d: SpendPoint) => present.reduce((s, r) => s + d[r.key], 0);
  const total = data.reduce((s, d) => s + dayTotal(d), 0);
  const peak = Math.max(0, ...data.map(dayTotal));
  return (
    <Card className="viz-root mb-6">
      <CardTitle
        description={`${usd(total)} across ${days.length} days · peak day ${usd(peak)}`}
        action={<ViewToggle table={table} onChange={setTable} />}
      >
        Daily spend by job
      </CardTitle>
      {present.length === 0 ? (
        <Empty>No AI usage recorded yet.</Empty>
      ) : table ? (
        <Table className="tabular">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-0 text-xs text-muted-foreground">Day</TableHead>
              {present.map((r) => <TableHead key={r.key} className="text-right text-xs text-muted-foreground">{r.label}</TableHead>)}
              <TableHead className="pr-0 text-right text-xs text-muted-foreground">Total</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((d) => (
              <TableRow key={d.day}>
                <TableCell className="pl-0 text-muted-foreground">{d.label}</TableCell>
                {present.map((r) => <TableCell key={r.key} className="text-right font-mono text-[13px]">{usd(d[r.key])}</TableCell>)}
                <TableCell className={cn("pr-0 text-right font-mono text-[13px] font-medium", dayTotal(d) > cap && "text-danger")}>{usd(dayTotal(d))}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <>
          <Legend
            items={[
              ...present.map((r) => ({ key: r.key, label: r.label, color: r.color, value: usd(sum(r.key)) })),
              { key: "cap", label: "Daily cap", color: "var(--text-secondary)", value: usd(cap), dashed: true },
            ]}
          />
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} margin={{ top: 8, right: 4, left: 0, bottom: 0 }} barCategoryGap="30%">
                <CartesianGrid vertical={false} stroke="var(--grid)" />
                <XAxis dataKey="label" tickLine={false} axisLine={false} tick={AXIS_TICK} tickMargin={8} minTickGap={16} />
                <YAxis tickLine={false} axisLine={false} width={48} tick={AXIS_TICK} tickFormatter={(v: number) => `$${v.toFixed(2)}`} />
                <Tooltip cursor={CURSOR} content={<SpendTooltip />} />
                <ReferenceLine
                  y={cap}
                  ifOverflow="extendDomain"
                  stroke="var(--text-secondary)"
                  strokeDasharray="4 4"
                />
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
  );
}

/* ------------------------------------------------------------------ per message & prompt cache */

/** Prompt cache series, fixed order: reads (cheap) first, writes (premium) second. */
const CACHE = [
  { key: "cacheReadTokens", label: "Cache read", color: "var(--series-1)" },
  { key: "cacheWriteTokens", label: "Cache write", color: "var(--series-2)" },
] as const;

type CacheDay = { day: string; label: string; turns: number; costUsd: number; costPerTurn: number; cacheReadTokens: number; cacheWriteTokens: number; inputTokens: number };

function CacheTooltip({ active, payload, label }: { active?: boolean; payload?: Array<{ payload: CacheDay }>; label?: string }) {
  if (!active || !payload?.length) return null;
  const p = payload[0]!.payload;
  return (
    <TipShell
      title={label}
      footer={
        <>
          <span>{p.turns} message{p.turns === 1 ? "" : "s"}</span>
          <span className="tabular font-mono">{p.turns ? `${perMessage(p.costPerTurn)} / msg` : "–"}</span>
        </>
      }
    >
      {CACHE.map((c) => <TipRow key={c.key} color={c.color} label={c.label} value={tokens(p[c.key])} />)}
    </TipShell>
  );
}

/** Chat turns from traces: cost per message, and how much of the prompt cache was written vs read. */
function PerMessageCard({ rows, days }: { rows: TraceDay[]; days: string[] }) {
  const [table, setTable] = useState(false);
  const data: CacheDay[] = days.map((day) => {
    const r = rows.find((x) => x.day === day);
    return {
      day,
      label: dayLabel(day),
      turns: r?.turns ?? 0,
      costUsd: r?.costUsd ?? 0,
      costPerTurn: r?.costPerTurn ?? 0,
      cacheReadTokens: r?.cacheReadTokens ?? 0,
      cacheWriteTokens: r?.cacheWriteTokens ?? 0,
      inputTokens: r?.inputTokens ?? 0,
    };
  });
  const turns = rows.reduce((s, r) => s + r.turns, 0);
  const cost = rows.reduce((s, r) => s + r.costUsd, 0);
  const read = rows.reduce((s, r) => s + r.cacheReadTokens, 0);
  const write = rows.reduce((s, r) => s + r.cacheWriteTokens, 0);
  const up = rows.reduce((s, r) => s + r.thumbsUp, 0);
  const down = rows.reduce((s, r) => s + r.thumbsDown, 0);
  return (
    <Card className="viz-root mb-6 p-0">
      <div className="px-5 pt-5">
        <CardTitle description="Chat replies from traces: what each one cost, and how the prompt cache was used." action={<ViewToggle table={table} onChange={setTable} />}>
          Cost per message and prompt cache
        </CardTitle>
      </div>
      {turns === 0 ? (
        <div className="px-5 pb-5">
          <Empty>No traced messages yet. Every reply Steward sends is traced from now on.</Empty>
        </div>
      ) : (
        <>
          <div className={cn(STRIP, "grid-cols-2 border-y lg:grid-cols-4")}>
            <Figure label="Cost per message" value={perMessage(cost / turns)} sub={`${turns} messages · ${usd(cost)}`} />
            <Figure label="Cache read" value={tokens(read)} sub="tokens, billed at a fraction" />
            <Figure label="Cache write" value={tokens(write)} sub={read + write ? `${pct(write / (read + write))} of cached tokens` : "no cache use"} />
            <Figure
              label="Your ratings"
              value={
                <span className="inline-flex items-center gap-4">
                  <span className="inline-flex items-center gap-1.5"><ThumbsUp className="size-4 text-muted-foreground" aria-label="Helpful" />{up}</span>
                  <span className="inline-flex items-center gap-1.5"><ThumbsDown className="size-4 text-muted-foreground" aria-label="Not helpful" />{down}</span>
                </span>
              }
              sub="rate replies in the chat"
            />
          </div>
          <div className="p-5">
            {table ? (
              <Table className="tabular">
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="pl-0 text-xs text-muted-foreground">Day</TableHead>
                    <TableHead className="text-right text-xs text-muted-foreground">Messages</TableHead>
                    <TableHead className="text-right text-xs text-muted-foreground">Cost / message</TableHead>
                    {CACHE.map((c) => <TableHead key={c.key} className="text-right text-xs text-muted-foreground">{c.label}</TableHead>)}
                    <TableHead className="pr-0 text-right text-xs text-muted-foreground">Uncached input</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.map((d) => (
                    <TableRow key={d.day}>
                      <TableCell className="pl-0 text-muted-foreground">{d.label}</TableCell>
                      <TableCell className="text-right font-mono text-[13px]">{d.turns}</TableCell>
                      <TableCell className="text-right font-mono text-[13px]">{d.turns ? perMessage(d.costPerTurn) : "–"}</TableCell>
                      {CACHE.map((c) => <TableCell key={c.key} className="text-right font-mono text-[13px]">{tokens(d[c.key])}</TableCell>)}
                      <TableCell className="pr-0 text-right font-mono text-[13px]">{tokens(d.inputTokens)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : (
              <>
                <Legend
                  items={CACHE.map((c) => ({ key: c.key, label: c.label, color: c.color, value: tokens(c.key === "cacheReadTokens" ? read : write) }))}
                  note="Prompt cache tokens per day"
                />
                <div className="h-56">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data} margin={{ top: 8, right: 4, left: 0, bottom: 0 }} barCategoryGap="30%">
                      <CartesianGrid vertical={false} stroke="var(--grid)" />
                      <XAxis dataKey="label" tickLine={false} axisLine={false} tick={AXIS_TICK} tickMargin={8} minTickGap={16} />
                      <YAxis tickLine={false} axisLine={false} width={48} tick={AXIS_TICK} tickFormatter={(v: number) => tokens(v)} />
                      <Tooltip cursor={CURSOR} content={<CacheTooltip />} />
                      {CACHE.map((c, i) => (
                        <Bar
                          key={c.key}
                          dataKey={c.key}
                          stackId="cache"
                          fill={c.color}
                          stroke="var(--surface-1)"
                          strokeWidth={2}
                          radius={i === CACHE.length - 1 ? [4, 4, 0, 0] : 0}
                          isAnimationActive={false}
                        />
                      ))}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </>
            )}
          </div>
        </>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ cost per message by model */

/** Chat model families, fixed slot order (color follows the model, never its rank). */
const MODELS = [
  { key: "opus", label: "Opus", color: "var(--series-1)" },
  { key: "sonnet", label: "Sonnet", color: "var(--series-2)" },
  { key: "haiku", label: "Haiku", color: "var(--series-3)" },
  { key: "other", label: "Other", color: "var(--series-other)" },
] as const;
type ModelKey = (typeof MODELS)[number]["key"];
const modelKey = (model: string): ModelKey => (/opus/i.test(model) ? "opus" : /sonnet/i.test(model) ? "sonnet" : /haiku/i.test(model) ? "haiku" : "other");

type ModelPoint = { day: string; label: string } & Record<ModelKey, number | null> & Record<`${ModelKey}Turns`, number>;

function ModelTooltip({ active, payload, label }: { active?: boolean; payload?: Array<{ payload: ModelPoint }>; label?: string }) {
  if (!active || !payload?.length) return null;
  const p = payload[0]!.payload;
  const present = MODELS.filter((m) => p[`${m.key}Turns`] > 0);
  if (!present.length) return null;
  return (
    <TipShell title={label}>
      {present.map((m) => (
        <TipRow key={m.key} color={m.color} label={`${m.label} · ${p[`${m.key}Turns`]} msg`} value={perMessage(p[m.key] ?? 0)} />
      ))}
    </TipShell>
  );
}

/** Cost per message by chat model (a tier switch shows as a new color). */
function ModelCard({ rows, days, className }: { rows: TraceModelDay[]; days: string[]; className?: string }) {
  const [table, setTable] = useState(false);
  const data: ModelPoint[] = days.map((day) => {
    const point = { day, label: dayLabel(day) } as ModelPoint;
    for (const m of MODELS) {
      const own = rows.filter((r) => r.day === day && modelKey(r.model) === m.key);
      const turns = own.reduce((s, r) => s + r.turns, 0);
      point[`${m.key}Turns`] = turns;
      point[m.key] = turns ? own.reduce((s, r) => s + r.costUsd, 0) / turns : null;
    }
    return point;
  });
  const present = MODELS.filter((m) => rows.some((r) => modelKey(r.model) === m.key));
  const ids = [...new Set(rows.map((r) => r.model))].sort();
  const avg = (k: ModelKey) => {
    const own = rows.filter((r) => modelKey(r.model) === k);
    const n = own.reduce((s, r) => s + r.turns, 0);
    return n ? perMessage(own.reduce((s, r) => s + r.costUsd, 0) / n) : "–";
  };
  return (
    <Card className={cn("viz-root", className)}>
      <CardTitle description="Average per day; a switch of chat tier shows as a new color." action={<ViewToggle table={table} onChange={setTable} />}>
        Cost per message by model
      </CardTitle>
      {present.length === 0 ? (
        <Empty>No traced messages yet.</Empty>
      ) : table ? (
        <>
          <Table className="tabular">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-0 text-xs text-muted-foreground">Day</TableHead>
                {present.map((m) => <TableHead key={m.key} className="text-right text-xs text-muted-foreground">{m.label} / msg</TableHead>)}
                {present.map((m) => <TableHead key={`${m.key}-n`} className="text-right text-xs text-muted-foreground last:pr-0">{m.label} msgs</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.map((d) => (
                <TableRow key={d.day}>
                  <TableCell className="pl-0 text-muted-foreground">{d.label}</TableCell>
                  {present.map((m) => <TableCell key={m.key} className="text-right font-mono text-[13px]">{d[m.key] === null ? "–" : perMessage(d[m.key]!)}</TableCell>)}
                  {present.map((m) => <TableCell key={`${m.key}-n`} className="text-right font-mono text-[13px] last:pr-0">{d[`${m.key}Turns`]}</TableCell>)}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <p className="mt-3 text-xs text-muted-foreground">
            Model ids: {ids.map((id) => <code key={id} className="mr-1.5 rounded border bg-muted px-1 py-px font-mono text-[11px] text-foreground">{id}</code>)}
          </p>
        </>
      ) : (
        <>
          <Legend items={present.map((m) => ({ key: m.key, label: m.label, color: m.color, value: avg(m.key) }))} />
          <div className="h-60">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} margin={{ top: 8, right: 4, left: 0, bottom: 0 }} barCategoryGap="24%" barGap={2}>
                <CartesianGrid vertical={false} stroke="var(--grid)" />
                <XAxis dataKey="label" tickLine={false} axisLine={false} tick={AXIS_TICK} tickMargin={8} minTickGap={16} />
                <YAxis tickLine={false} axisLine={false} width={52} tick={AXIS_TICK} tickFormatter={(v: number) => `$${v.toFixed(3)}`}
                  tickCount={4} />
                <Tooltip cursor={CURSOR} content={<ModelTooltip />} />
                {present.map((m) => (
                  <Bar key={m.key} dataKey={m.key} fill={m.color} radius={[3, 3, 0, 0]} maxBarSize={14} isAnimationActive={false} />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ week over week */

type Delta = { text: string; tone: "good" | "bad" | "neutral"; dir: "up" | "down" | "flat" };

/** Relative change ("−12%") or percentage points ("+3 pts"); `lowerIsBetter` picks the tone. */
function delta(cur: number | null, prev: number | null, kind: "relative" | "points", lowerIsBetter: boolean | null): Delta | null {
  if (cur === null || prev === null) return null;
  let n: number;
  let unit: string;
  if (kind === "points") {
    n = Math.round((cur - prev) * 100);
    unit = " pts";
  } else {
    if (prev === 0) return null;
    n = Math.round(((cur - prev) / prev) * 100);
    unit = "%";
  }
  if (n === 0) return { text: `0${unit}`, tone: "neutral", dir: "flat" };
  const dir = n > 0 ? "up" : "down";
  const tone = lowerIsBetter === null ? "neutral" : (n < 0) === lowerIsBetter ? "good" : "bad";
  return { text: `${n > 0 ? "+" : "−"}${Math.abs(n)}${unit}`, tone, dir };
}

function DeltaText({ d }: { d: Delta | null }) {
  if (!d) return <span className="text-muted-foreground">–</span>;
  const Icon = d.dir === "up" ? ArrowUpRight : d.dir === "down" ? ArrowDownRight : null;
  return (
    <span className={cn("inline-flex items-center justify-end gap-0.5 font-mono text-[13px]", d.tone === "good" ? "text-success" : d.tone === "bad" ? "text-danger" : "text-muted-foreground")}>
      {Icon && <Icon className="size-3.5" />}
      {d.text}
    </span>
  );
}

/** The last 7 days against the 7 before: cost per message, cache-write share, message count. */
function CompareCard({ compare, className }: { compare?: { current: TraceWindow; previous: TraceWindow }; className?: string }) {
  const cur = compare?.current;
  const prev = compare?.previous;
  const has = cur && prev && (cur.turns > 0 || prev.turns > 0);
  const metrics = has
    ? [
        {
          label: "Cost per message",
          cur: cur.costPerTurn === null ? "–" : perMessage(cur.costPerTurn),
          prev: prev.costPerTurn === null ? "–" : perMessage(prev.costPerTurn),
          d: delta(cur.costPerTurn, prev.costPerTurn, "relative", true),
        },
        {
          label: "Cache-write share",
          cur: cur.cacheWriteShare === null ? "–" : pct(cur.cacheWriteShare),
          prev: prev.cacheWriteShare === null ? "–" : pct(prev.cacheWriteShare),
          d: delta(cur.cacheWriteShare, prev.cacheWriteShare, "points", true),
        },
        { label: "Messages", cur: String(cur.turns), prev: String(prev.turns), d: delta(cur.turns, prev.turns, "relative", null) },
      ]
    : [];
  return (
    <Card className={cn("flex flex-col", className)}>
      <CardTitle description="Chat replies, the last 7 days against the 7 before.">Week over week</CardTitle>
      {!has ? (
        <Empty>Nothing to compare yet. Figures appear after a week of traced messages.</Empty>
      ) : (
        <>
          <Table className="tabular">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-0 text-xs text-muted-foreground">Metric</TableHead>
                <TableHead className="text-right text-xs text-muted-foreground">Last 7d</TableHead>
                <TableHead className="text-right text-xs text-muted-foreground">Prior 7d</TableHead>
                <TableHead className="pr-0 text-right text-xs text-muted-foreground">Change</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {metrics.map((m) => (
                <TableRow key={m.label} className="hover:bg-transparent">
                  <TableCell className="py-3 pl-0 font-medium">{m.label}</TableCell>
                  <TableCell className="py-3 text-right font-mono text-[13px]">{m.cur}</TableCell>
                  <TableCell className="py-3 text-right font-mono text-[13px] text-muted-foreground">{m.prev}</TableCell>
                  <TableCell className="py-3 pr-0 text-right"><DeltaText d={m.d} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <p className="mt-auto pt-4 text-xs leading-relaxed text-muted-foreground">
            Cache writes cost more than reads, so a lower write share means the prompt cache is doing its job.
          </p>
        </>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ audit log */

function AuditCard({ calls, loading }: { calls?: ToolCall[]; loading: boolean }) {
  const [filter, setFilter] = useState<"all" | "failed">("all");
  const failed = calls?.filter((c) => !c.ok).length ?? 0;
  const shown = (calls ?? []).filter((c) => filter === "all" || !c.ok);
  return (
    <Card className="p-0">
      <div className="px-5 pt-5">
        <CardTitle
          description="Every tool call the agent made on your data, newest first."
          action={
            calls?.length ? (
              <ToggleGroup type="single" variant="outline" size="sm" value={filter} onValueChange={(v) => v && setFilter(v as "all" | "failed")} aria-label="Filter">
                <ToggleGroupItem value="all" className="h-7 gap-1.5 px-2.5 text-xs">
                  All <span className="tabular font-mono text-muted-foreground">{calls.length}</span>
                </ToggleGroupItem>
                <ToggleGroupItem value="failed" className="h-7 gap-1.5 px-2.5 text-xs">
                  Failed <span className="tabular font-mono text-muted-foreground">{failed}</span>
                </ToggleGroupItem>
              </ToggleGroup>
            ) : undefined
          }
        >
          Audit log
        </CardTitle>
      </div>
      {loading ? (
        <Spinner />
      ) : !calls?.length ? (
        <Empty>No actions yet.</Empty>
      ) : shown.length === 0 ? (
        <Empty>No failed actions.</Empty>
      ) : (
        <div className="max-h-[560px] overflow-auto border-t">
          <table className="w-full text-sm">
            <TableHeader className="sticky top-0 z-10 bg-muted/60 backdrop-blur supports-[backdrop-filter]:bg-muted/60">
              <TableRow className="hover:bg-transparent">
                <TableHead className="h-9 w-28 pl-5 text-xs text-muted-foreground">Status</TableHead>
                <TableHead className="h-9 w-48 text-xs text-muted-foreground">Tool</TableHead>
                <TableHead className="h-9 text-xs text-muted-foreground">Summary</TableHead>
                <TableHead className="h-9 w-36 pr-5 text-right text-xs text-muted-foreground">Time</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((c) => {
                const at = new Date(c.createdAt);
                const summary = c.result.slice(0, 200);
                return (
                  <TableRow key={c.id}>
                    <TableCell className="pl-5">
                      <StatusDot tone={c.ok ? "good" : "bad"}>{c.ok ? "Success" : "Failed"}</StatusDot>
                    </TableCell>
                    <TableCell>
                      <code className="inline-flex h-5 items-center rounded border bg-muted px-1.5 font-mono text-[11px] text-foreground">{c.tool}</code>
                    </TableCell>
                    <TableCell className="w-full max-w-0 truncate text-muted-foreground" title={summary}>
                      {summary}
                    </TableCell>
                    <TableCell className="tabular pr-5 text-right font-mono text-xs text-muted-foreground" title={at.toLocaleString()}>
                      {stampFmt.format(at)}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </table>
        </div>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ page */

export function Usage() {
  const usage = useQuery({ queryKey: ["usage"], queryFn: () => api.get<{ rows: UsageRow[]; budget: { daily: number; proactive: number } }>("/api/usage?days=14") });
  const audit = useQuery({ queryKey: ["audit"], queryFn: () => api.get<ToolCall[]>("/api/audit?limit=100") });
  const turns = useQuery({ queryKey: ["traces", "stats"], queryFn: () => api.get<TraceStats>("/api/traces/stats?days=14") });
  const [range, setRange] = useState<"7" | "14">("14");

  if (usage.isLoading) return <Spinner />;
  if (usage.error || !usage.data) return <ErrorNote error={usage.error} />;
  const { budget } = usage.data;
  const days = lastDays(Number(range));
  const inRange = new Set(days);
  const rows = usage.data.rows.filter((r) => inRange.has(r.day));
  const today = usage.data.rows.filter((r) => r.day === days.at(-1));
  const todaySpend = today.reduce((s, r) => s + r.costUsd, 0);
  const todayRequests = today.reduce((s, r) => s + r.requests, 0);
  const chatRequests = today.filter((r) => r.route === "chat").reduce((s, r) => s + r.requests, 0);
  const proactiveToday = today.filter((r) => r.route !== "chat").reduce((s, r) => s + r.costUsd, 0);
  const inTok = rows.reduce((s, r) => s + r.inputTokens + r.cacheReadTokens, 0);
  const cacheShare = inTok ? rows.reduce((s, r) => s + r.cacheReadTokens, 0) / inTok : 0;
  const total = rows.reduce((s, r) => s + r.costUsd, 0);
  const traceRows = (turns.data?.rows ?? []).filter((r) => inRange.has(r.day));
  const modelRows = (turns.data?.byModel ?? []).filter((r) => inRange.has(r.day));

  return (
    <>
      <PageHeader
        title="Usage & audit"
        subtitle="What Steward costs to run, and every action it took on your data."
        actions={
          <ToggleGroup type="single" variant="outline" size="sm" value={range} onValueChange={(v) => v && setRange(v as "7" | "14")} aria-label="Range">
            <ToggleGroupItem value="7" className="px-3 text-xs">Last 7 days</ToggleGroupItem>
            <ToggleGroupItem value="14" className="px-3 text-xs">Last 14 days</ToggleGroupItem>
          </ToggleGroup>
        }
      />

      <div className={cn(STRIP, "mb-6 grid-cols-2 rounded-lg border shadow-xs lg:grid-cols-4")}>
        <Figure label="Spend today" value={<>{usd(todaySpend)}<Of>{usd(budget.daily)}</Of></>}>
          <Meter used={todaySpend} limit={budget.daily} label="Share of the daily cap used" />
        </Figure>
        <Figure label="Background work today" value={<>{usd(proactiveToday)}<Of>{usd(budget.proactive)}</Of></>}>
          <Meter used={proactiveToday} limit={budget.proactive} label="Share of the proactive allowance used" />
        </Figure>
        <Figure label="Requests today" value={todayRequests.toLocaleString()} sub={`${chatRequests} chat · ${todayRequests - chatRequests} background`} />
        <Figure label="Prompt cache hit rate" value={pct(cacheShare)} sub={`of input tokens · ${usd(total)} spent in ${range} days`} />
      </div>

      <PlanUsageNote />
      <SpendCard rows={rows} days={days} cap={budget.daily} />
      <PerMessageCard rows={traceRows} days={days} />

      <div className="mb-6 grid gap-6 lg:grid-cols-5">
        <ModelCard rows={modelRows} days={days} className="lg:col-span-3" />
        <CompareCard compare={turns.data?.compare} className="lg:col-span-2" />
      </div>

      <AuditCard calls={audit.data} loading={audit.isLoading} />
    </>
  );
}
