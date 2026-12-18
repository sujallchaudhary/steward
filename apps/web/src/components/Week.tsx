/** The week ahead (GET /api/outlook): a compact strip of tentative days, and deadline-risk badges. */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CalendarRange } from "lucide-react";
import { Badge, Card, CardTitle, ErrorNote, cn } from "./ui.tsx";
import { type DeadlineRisk, type Outlook, type RiskStatus, api } from "../lib/api.ts";
import { dayTime, hhmm } from "../lib/format.ts";

export function useOutlook() {
  return useQuery({ queryKey: ["outlook"], queryFn: () => api.get<Outlook>("/api/outlook"), refetchInterval: 5 * 60_000 });
}

/** "45 min", "2 h", "2 h 30" (mirrors minutesText in core). */
export const minutesText = (m: number) => (m < 120 ? `${Math.round(m)} min` : m % 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}` : `${m / 60} h`);

const weekday = (date: string) => new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
const dayNum = (date: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
const longDay = (date: string) => new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));

const RISK: Record<Exclude<RiskStatus, "on_track">, { label: string; tone: "bad" | "warn" }> = {
  wont_fit: { label: "Won't fit", tone: "bad" },
  at_risk: { label: "At risk", tone: "warn" },
};

/** A badge for a task whose deadline is at risk or won't fit (nothing when on track). */
export function RiskBadge({ risk }: { risk: DeadlineRisk | undefined }) {
  if (!risk || risk.status === "on_track") return null;
  const r = RISK[risk.status];
  return (
    <Badge tone={r.tone} title={`About ${minutesText(risk.remainingMin)} of work left, ${minutesText(risk.freeBeforeMin)} free before the deadline`}>
      <AlertTriangle />
      {r.label}
    </Badge>
  );
}

/** Risk per task id, for badges. */
export function useRisks(): Map<string, DeadlineRisk> {
  const { data } = useOutlook();
  return new Map((data?.risks ?? []).map((r) => [r.taskId, r]));
}

export function ThisWeek({ tz }: { tz: string }) {
  const { data, error } = useOutlook();
  const [open, setOpen] = useState<string | null>(null);
  if (error) return <Card><ErrorNote error={error} /></Card>;
  if (!data) return null;
  const risky = data.risks.filter((r) => r.status !== "on_track");
  const lateByDate = new Map<string, number>();
  for (const u of data.wontFit) lateByDate.set(u.date, (lateByDate.get(u.date) ?? 0) + 1);
  const shown = data.days.find((d) => d.date === open);
  const shownWork = shown ? shown.blocks.filter((b) => b.kind !== "lunch" && b.kind !== "free") : [];
  const extraWontFit = data.wontFit.filter((u) => !u.taskId || !risky.some((r) => r.taskId === u.taskId));
  return (
    <Card>
      <CardTitle icon={<CalendarRange />} description="Tentative plan for the next days. Not written to your calendar.">
        This week
      </CardTitle>
      <div className="grid grid-cols-3 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-6" role="list">
        {data.days.map((d) => {
          const work = d.blocks.filter((b) => b.kind !== "lunch" && b.kind !== "free");
          const items = new Set(work.map((b) => b.taskId ?? b.title)).size;
          const late = lateByDate.get(d.date) ?? 0;
          const load = d.freeMinutes > 0 ? Math.min(1, d.plannedMinutes / d.freeMinutes) : d.plannedMinutes > 0 ? 1 : 0;
          const selected = open === d.date;
          return (
            <button
              key={d.date}
              role="listitem"
              onClick={() => setOpen(selected ? null : d.date)}
              aria-expanded={selected}
              className={cn(
                "relative flex flex-col gap-2 px-3 py-2.5 text-left outline-none transition-colors focus-visible:z-10 focus-visible:ring-[3px] focus-visible:ring-ring/50",
                selected ? "bg-muted" : "bg-card hover:bg-muted/50",
              )}
            >
              {selected && <span className="absolute inset-x-0 top-0 h-0.5 bg-brand" aria-hidden />}
              <span className="flex items-baseline justify-between gap-1">
                <span className="text-xs font-medium text-foreground">{weekday(d.date)}</span>
                <span className="tabular text-[11px] text-muted-foreground">{dayNum(d.date)}</span>
              </span>
              <span className="flex items-center gap-1.5 text-sm font-medium tabular">
                {items ? `${items} item${items > 1 ? "s" : ""}` : <span className="font-normal text-muted-foreground">Open</span>}
                {late > 0 && <span className="size-1.5 rounded-full bg-danger" title={`${late} won't make the deadline`} aria-label={`${late} won't make the deadline`} />}
              </span>
              <span className="space-y-1">
                <span className="block h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
                  <span className={cn("block h-full rounded-full", late > 0 ? "bg-danger" : "bg-foreground/70")} style={{ width: `${Math.round(load * 100)}%` }} />
                </span>
                <span className="tabular block truncate text-[11px] text-muted-foreground" title={`${minutesText(d.plannedMinutes)} planned of ${minutesText(d.freeMinutes)} free`}>
                  {d.plannedMinutes > 0 ? `${minutesText(d.plannedMinutes)} of ${minutesText(d.freeMinutes)}` : `${minutesText(d.freeMinutes)} free`}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {shown && (
        <div className="mt-4">
          <p className="label mb-1">{longDay(shown.date)}</p>
          {shownWork.length === 0 ? (
            <p className="py-2 text-[13px] text-muted-foreground">Nothing planned yet: free for whatever comes up.</p>
          ) : (
            <ul className="-mx-2 divide-y divide-border/60">
              {shownWork.map((b, i) => (
                <li key={i} className="flex gap-3 px-2 py-2 transition-colors hover:bg-muted/50">
                  <span className="tabular w-[92px] shrink-0 pt-px font-mono text-xs text-muted-foreground">
                    {hhmm(b.start)}
                    <span className="text-muted-foreground/60">–{hhmm(b.end)}</span>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">
                      {b.title}
                      {b.part && <span className="ml-1.5 text-xs font-normal text-muted-foreground">part {b.part}</span>}
                    </span>
                    {b.why && <span className="block truncate text-xs text-muted-foreground">{b.why}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {(risky.length > 0 || extraWontFit.length > 0) && (
        <div className="mt-4 border-t pt-3">
          <p className="label mb-1">Deadlines</p>
          <ul className="-mx-2 divide-y divide-border/60">
            {risky.map((r) => (
              <li key={r.taskId} className="flex items-start gap-3 px-2 py-2 transition-colors hover:bg-muted/50">
                <span className="w-[92px] shrink-0">
                  <RiskBadge risk={r} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{r.title}</span>
                  <span className="block text-xs text-muted-foreground">
                    ≈{minutesText(r.remainingMin)} left · {minutesText(r.freeBeforeMin)} free before
                  </span>
                </span>
                <span className="tabular shrink-0 pt-px font-mono text-xs text-muted-foreground">{dayTime(r.due, tz)}</span>
              </li>
            ))}
            {extraWontFit.map((u) => (
              <li key={`${u.date}-${u.key}`} className="flex items-start gap-3 px-2 py-2 transition-colors hover:bg-muted/50">
                <span className="w-[92px] shrink-0">
                  <Badge tone="bad">
                    <AlertTriangle />
                    Won't fit
                  </Badge>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{u.title}</span>
                  <span className="block text-xs text-muted-foreground">
                    ≈{minutesText(u.minutes)} · {u.reason}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
