import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Clock, Laptop, Smartphone } from "lucide-react";
import { useState } from "react";
import { DayStrip, KIND_COLOR, KindLegend } from "../components/DayStrip.tsx";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, PageHeader, Select, Spinner } from "../components/ui.tsx";
import { type ActivitySummary, CATEGORY_META, api } from "../lib/api.ts";
import { hhmm, longDate } from "../lib/format.ts";
import { Link } from "../lib/router.tsx";

const shift = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const today = () => new Date().toLocaleDateString("en-CA");
const mins = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card className="p-4">
      <p className="text-xs text-stone-500 dark:text-stone-400">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums tracking-tight">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-stone-500 dark:text-stone-400">{sub}</p>}
    </Card>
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
  return (
    <>
      <PageHeader
        title="Time"
        subtitle="How your days actually go, from your Mac and iPhone. Breaks you declare are never counted against you."
        actions={
          <div className="flex items-center gap-1">
            <Button size="sm" variant="ghost" onClick={() => setDay(shift(day, -1))} aria-label="Previous day"><ChevronLeft className="size-4" /></Button>
            <span className="min-w-40 text-center text-sm font-medium">{longDate(day)}</span>
            <Button size="sm" variant="ghost" onClick={() => setDay(shift(day, 1))} disabled={day >= today()} aria-label="Next day"><ChevronRight className="size-4" /></Button>
          </div>
        }
      />
      {isLoading ? (
        <Spinner />
      ) : error || !s ? (
        <ErrorNote error={error} />
      ) : s.trackedMinutes === 0 ? (
        <Card>
          <Empty>
            No activity for this day. <Link href="/connectors" className="underline">Connect your Mac and iPhone</Link> to see where your time goes.
          </Empty>
        </Card>
      ) : (
        <>
          <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Tracked" value={mins(s.trackedMinutes)} sub={`${Math.round(s.coverage * 100)}% of waking time`} />
            <Stat label="Productive" value={mins(s.byCategory.filter((c) => c.kind === "productive").reduce((a, c) => a + c.minutes, 0))} />
            <Stat label="Leisure, unplanned" value={mins(s.unplannedLeisureMinutes)} sub={`${mins(s.intentionalLeisureMinutes)} more during declared breaks`} />
            <Stat
              label="Devices"
              value={`${mins(Math.round(s.bySource.mac ?? 0))} · ${mins(Math.round(s.bySource.ios ?? 0))}`}
              sub="Mac · iPhone"
            />
          </div>

          <Card className="mb-5">
            <CardTitle icon={<Clock className="size-4 text-sky-600" />} action={<KindLegend />}>
              Your day, 15 minutes at a time
            </CardTitle>
            <DayStrip s={s} nowMinute={day === today() ? new Date().getHours() * 60 + new Date().getMinutes() : undefined} />
            {s.untracked.length > 0 && (
              <p className="mt-2 text-xs text-stone-500 dark:text-stone-400">
                Untracked: {s.untracked.map((u) => `${hhmm(u.start)}–${hhmm(u.end)}`).join(", ")}. Steward asks about these at check-out.
              </p>
            )}
          </Card>

          <div className="grid gap-5 lg:grid-cols-2">
            <Card className="viz-root">
              <CardTitle>By category</CardTitle>
              <ul className="space-y-2.5">
                {s.byCategory.map((c) => (
                  <li key={c.category}>
                    <div className="mb-1 flex justify-between text-sm">
                      <span>{c.label}</span>
                      <span className="tabular-nums text-stone-500 dark:text-stone-400">{mins(c.minutes)}</span>
                    </div>
                    <div className="h-2 rounded-full bg-stone-100 dark:bg-stone-800">
                      <div className="h-2 rounded-full" style={{ width: `${(c.minutes / max) * 100}%`, background: KIND_COLOR[c.kind] }} />
                    </div>
                  </li>
                ))}
              </ul>
            </Card>

            <Card className="p-0">
              <div className="px-5 pt-5">
                <CardTitle>Top apps & sites</CardTitle>
                <p className="-mt-2 mb-3 text-xs text-stone-500 dark:text-stone-400">Wrong category? Change it: Steward learns, and past days update too.</p>
              </div>
              {s.top.length === 0 ? (
                <Empty>Nothing yet.</Empty>
              ) : (
                <ul className="divide-y divide-stone-100 dark:divide-stone-800">
                  {s.top.map((t) => (
                    <li key={`${t.source}:${t.name}`} className="flex items-center gap-3 px-5 py-2">
                      {t.source === "ios" ? <Smartphone className="size-4 shrink-0 text-stone-400" /> : <Laptop className="size-4 shrink-0 text-stone-400" />}
                      <span className="min-w-0 flex-1 truncate text-sm" title={t.name}>{t.name}</span>
                      <span className="w-14 text-right text-xs tabular-nums text-stone-500">{mins(t.minutes)}</span>
                      {t.name === "redacted" ? (
                        <Badge>private</Badge>
                      ) : (
                        <Select
                          className="h-8 w-40 text-xs"
                          value={t.category ?? ""}
                          onChange={(e) => recat.mutate({ field: t.kind, value: t.name, category: e.target.value })}
                          aria-label={`Category for ${t.name}`}
                        >
                          {!t.category && <option value="">Uncategorised</option>}
                          {Object.entries(CATEGORY_META).filter(([k]) => k !== "private").map(([k, m]) => (
                            <option key={k} value={k}>{m.label}</option>
                          ))}
                        </Select>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <div className="px-5 pb-3"><ErrorNote error={recat.error} /></div>
            </Card>
          </div>
        </>
      )}
    </>
  );
}
