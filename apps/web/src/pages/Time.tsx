import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Laptop, Smartphone } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DayStrip, KIND_COLOR, KIND_LABEL, KindLegend } from "../components/DayStrip.tsx";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, PageHeader, Select, Spinner, cn } from "../components/ui.tsx";
import { type ActivitySummary, CATEGORY_META, api } from "../lib/api.ts";
import { hhmm, longDate } from "../lib/format.ts";
import { Link } from "../lib/router.tsx";

const shift = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const today = () => new Date().toLocaleDateString("en-CA");
const mins = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);
const share = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%");

type Kind = keyof typeof KIND_COLOR;
const KINDS: Kind[] = ["productive", "neutral", "leisure"];

function Figure({ label, value, sub }: { label: ReactNode; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="min-w-0 px-5 py-4">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <div className="tabular mt-1 text-2xl font-semibold tracking-tight text-foreground">{value}</div>
      {sub && <p className="mt-0.5 truncate text-xs text-muted-foreground">{sub}</p>}
    </div>
  );
}

/** Previous / date / next, as one bordered control. */
function DayPicker({ day, onChange }: { day: string; onChange: (day: string) => void }) {
  const isToday = day >= today();
  return (
    <div className="flex items-center gap-2">
      {!isToday && (
        <Button size="sm" onClick={() => onChange(today())}>
          Today
        </Button>
      )}
      <div className="flex h-8 items-center rounded-md border bg-card shadow-xs">
        <button
          onClick={() => onChange(shift(day, -1))}
          aria-label="Previous day"
          className="flex h-full w-8 items-center justify-center rounded-l-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <ChevronLeft className="size-4" />
        </button>
        <span className="tabular min-w-44 border-x px-3 text-center text-[13px] font-medium leading-[30px]">{longDate(day)}</span>
        <button
          onClick={() => onChange(shift(day, 1))}
          disabled={isToday}
          aria-label="Next day"
          className="flex h-full w-8 items-center justify-center rounded-r-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        >
          <ChevronRight className="size-4" />
        </button>
      </div>
    </div>
  );
}

/** Productive / neutral / leisure as one segmented bar, with values in the legend (identity never color-only). */
function KindSplit({ byKind, total }: { byKind: Record<Kind, number>; total: number }) {
  const present = KINDS.filter((k) => byKind[k] > 0);
  return (
    <div className="viz-root">
      <div className="flex h-2 gap-[2px] overflow-hidden rounded-full">
        {present.map((k) => (
          <div key={k} title={`${KIND_LABEL[k]}: ${mins(byKind[k])}`} style={{ flexGrow: byKind[k], background: KIND_COLOR[k] }} />
        ))}
      </div>
      <div className="mt-3 grid grid-cols-3 gap-3">
        {KINDS.map((k) => (
          <div key={k} className="min-w-0">
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="size-2 shrink-0 rounded-[2px]" style={{ background: KIND_COLOR[k] }} />
              {KIND_LABEL[k]}
            </p>
            <p className="tabular mt-0.5 text-sm font-medium">
              {mins(byKind[k])} <span className="font-normal text-muted-foreground">· {share(byKind[k], total)}</span>
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

export function Time() {
  const [day, setDay] = useState(today());
  const qc = useQueryClient();
  const { data: s, isLoading, error } = useQuery({ queryKey: ["time", day], queryFn: () => api.get<ActivitySummary>(`/api/time?date=${day}`) });
  const recat = useMutation({
    mutationFn: (v: { field: "app" | "domain"; value: string; category: string }) => api.post("/api/time/category", v),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["time"] }),
  });

  const max = Math.max(1, ...(s?.byCategory.map((c) => c.minutes) ?? [1]));
  const byKind = { productive: 0, neutral: 0, leisure: 0 } as Record<Kind, number>;
  for (const c of s?.byCategory ?? []) byKind[c.kind] += c.minutes;
  const categorised = byKind.productive + byKind.neutral + byKind.leisure;
  return (
    <>
      <PageHeader
        title="Time"
        subtitle="Where your time goes, from your Mac and iPhone. Declared breaks never count against you."
        actions={<DayPicker day={day} onChange={setDay} />}
      />
      {isLoading ? (
        <Spinner />
      ) : error || !s ? (
        <ErrorNote error={error} />
      ) : s.trackedMinutes === 0 ? (
        <Card>
          <Empty>
            No activity for this day.{" "}
            <Link href="/connectors" className="font-medium text-foreground underline underline-offset-4">
              Connect your Mac and iPhone
            </Link>{" "}
            to see where your time goes.
          </Empty>
        </Card>
      ) : (
        <>
          <div className="mb-6 grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border shadow-xs lg:grid-cols-4 [&>*]:bg-card">
            <Figure label="Tracked" value={mins(s.trackedMinutes)} sub={`${Math.round(s.coverage * 100)}% of waking time`} />
            <Figure label="Productive" value={mins(byKind.productive)} sub={`${share(byKind.productive, categorised)} of tracked time`} />
            <Figure label="Leisure, unplanned" value={mins(s.unplannedLeisureMinutes)} sub={`${mins(s.intentionalLeisureMinutes)} more during declared breaks`} />
            <Figure
              label="Mac / iPhone"
              value={
                <>
                  {mins(Math.round(s.bySource.mac ?? 0))}
                  <span className="text-base font-normal text-muted-foreground"> / {mins(Math.round(s.bySource.ios ?? 0))}</span>
                </>
              }
              sub="tracked per device"
            />
          </div>

          <Card className="mb-6">
            <CardTitle description="Each cell is 15 minutes, colored by the kind of activity. Hover a cell for the category." action={<KindLegend />}>
              Day timeline
            </CardTitle>
            <DayStrip s={s} nowMinute={day === today() ? new Date().getHours() * 60 + new Date().getMinutes() : undefined} />
            {s.untracked.length > 0 && (
              <p className="mt-3 border-t pt-3 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">Untracked</span>{" "}
                <span className="tabular font-mono">{s.untracked.map((u) => `${hhmm(u.start)}–${hhmm(u.end)}`).join(", ")}</span>
                <span className="mx-1.5">·</span>Steward asks about these at check-out.
              </p>
            )}
          </Card>

          <div className="grid items-start gap-6 lg:grid-cols-5">
            <Card className="viz-root lg:col-span-2">
              <CardTitle description={`${mins(categorised)} categorised`}>By category</CardTitle>
              <KindSplit byKind={byKind} total={categorised} />
              <ul className="mt-5 space-y-3 border-t pt-4">
                {s.byCategory.map((c) => (
                  <li key={c.category} className="grid grid-cols-[minmax(0,8.5rem)_1fr_auto] items-center gap-3">
                    <span className="truncate text-[13px]" title={`${c.label} · ${KIND_LABEL[c.kind]}`}>{c.label}</span>
                    <div className="h-1.5 rounded-full bg-muted">
                      <div className="h-1.5 rounded-full" style={{ width: `${(c.minutes / max) * 100}%`, background: KIND_COLOR[c.kind] }} />
                    </div>
                    <span className="tabular w-16 text-right font-mono text-xs text-muted-foreground">{mins(c.minutes)}</span>
                  </li>
                ))}
              </ul>
            </Card>

            <Card className="p-0 lg:col-span-3">
              <div className="px-5 pt-5">
                <CardTitle description="Wrong category? Change it: Steward learns, and past days update too.">Top apps and sites</CardTitle>
              </div>
              {s.top.length === 0 ? (
                <Empty>Nothing yet.</Empty>
              ) : (
                <Table>
                  <TableHeader className="bg-muted/50">
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="h-9 pl-5 text-xs text-muted-foreground">Name</TableHead>
                      <TableHead className="h-9 text-right text-xs text-muted-foreground">Time</TableHead>
                      <TableHead className="h-9 pr-5 text-xs text-muted-foreground">Category</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {s.top.map((t) => (
                      <TableRow key={`${t.source}:${t.name}`}>
                        <TableCell className="max-w-0 w-full pl-5">
                          <span className="flex min-w-0 items-center gap-2.5">
                            {t.source === "ios" ? (
                              <Smartphone className="size-3.5 shrink-0 text-muted-foreground" aria-label="iPhone" />
                            ) : (
                              <Laptop className="size-3.5 shrink-0 text-muted-foreground" aria-label="Mac" />
                            )}
                            <span className={cn("truncate text-[13px]", t.kind === "domain" && "font-mono text-xs")} title={t.name}>
                              {t.name}
                            </span>
                          </span>
                        </TableCell>
                        <TableCell className="tabular text-right font-mono text-xs text-muted-foreground">{mins(t.minutes)}</TableCell>
                        <TableCell className="py-1.5 pr-5">
                          {t.name === "redacted" ? (
                            <Badge>Private</Badge>
                          ) : (
                            <Select
                              className="h-8 w-44 text-xs"
                              value={t.category ?? ""}
                              onChange={(e) => recat.mutate({ field: t.kind, value: t.name, category: e.target.value })}
                              aria-label={`Category for ${t.name}`}
                            >
                              {!t.category && <option value="">Uncategorised</option>}
                              {Object.entries(CATEGORY_META)
                                .filter(([k]) => k !== "private")
                                .map(([k, m]) => (
                                  <option key={k} value={k}>
                                    {m.label}
                                  </option>
                                ))}
                            </Select>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {recat.error ? (
                <div className="px-5 py-3">
                  <ErrorNote error={recat.error} />
                </div>
              ) : null}
            </Card>
          </div>
        </>
      )}
    </>
  );
}
