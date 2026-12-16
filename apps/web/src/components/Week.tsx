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

const RISK: Record<Exclude<RiskStatus, "on_track">, { label: string; tone: "bad" | "warn" }> = {
  wont_fit: { label: "won't fit", tone: "bad" },
  at_risk: { label: "at risk", tone: "warn" },
};

/** A badge for a task whose deadline is at risk or won't fit (nothing when on track). */
export function RiskBadge({ risk }: { risk: DeadlineRisk | undefined }) {
  if (!risk || risk.status === "on_track") return null;
  const r = RISK[risk.status];
  return (
    <Badge tone={r.tone} title={`About ${minutesText(risk.remainingMin)} of work left, ${minutesText(risk.freeBeforeMin)} free before the deadline`}>
      <AlertTriangle className="size-3" />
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
  return (
    <Card>
      <CardTitle icon={<CalendarRange className="size-4 text-sky-600" />} action={<span className="text-[11px] text-stone-500">tentative · not on your calendar</span>}>
        This week
      </CardTitle>
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-6" role="list">
        {data.days.map((d) => {
          const work = d.blocks.filter((b) => b.kind !== "lunch" && b.kind !== "free");
          const items = new Set(work.map((b) => b.taskId ?? b.title)).size;
          const late = lateByDate.get(d.date) ?? 0;
          return (
            <button
              key={d.date}
              role="listitem"
              onClick={() => setOpen(open === d.date ? null : d.date)}
              aria-expanded={open === d.date}
              className={cn(
                "rounded-xl px-2.5 py-2 text-left ring-1 ring-inset transition",
                open === d.date ? "bg-sky-50 ring-sky-200 dark:bg-sky-950/40 dark:ring-sky-900" : "bg-stone-50 ring-transparent hover:ring-stone-200 dark:bg-stone-900 dark:hover:ring-stone-700",
              )}
            >
              <p className="flex items-center justify-between text-xs font-semibold">
                {weekday(d.date)}
                {late > 0 && <span className="size-1.5 rounded-full bg-red-500" aria-label={`${late} won't make the deadline`} />}
              </p>
              <p className="text-[11px] text-stone-500 dark:text-stone-400">{dayNum(d.date)}</p>
              <p className="mt-1 text-xs tabular-nums">{items ? `${items} item${items > 1 ? "s" : ""}` : "open"}</p>
              <p className="text-[11px] tabular-nums text-stone-500 dark:text-stone-400">
                {minutesText(d.plannedMinutes)} / {minutesText(d.freeMinutes)}
              </p>
            </button>
          );
        })}
      </div>
      {shown && (
        <ul className="mt-3 space-y-1 text-sm">
          {shown.blocks.filter((b) => b.kind !== "lunch" && b.kind !== "free").length === 0 && <li className="text-xs text-stone-500">Nothing planned yet: free for whatever comes up.</li>}
          {shown.blocks
            .filter((b) => b.kind !== "lunch" && b.kind !== "free")
            .map((b, i) => (
              <li key={i} className="flex gap-3">
                <span className="w-24 shrink-0 text-xs tabular-nums text-stone-500">
                  {hhmm(b.start)}–{hhmm(b.end)}
                </span>
                <span className="min-w-0">
                  <span className="truncate">{b.title}{b.part ? ` (${b.part})` : ""}</span>
                  {b.why && <span className="block text-[11px] text-stone-500 dark:text-stone-400">{b.why}</span>}
                </span>
              </li>
            ))}
        </ul>
      )}
      {(risky.length > 0 || data.wontFit.length > 0) && (
        <div className="mt-4 space-y-1.5 border-t border-[var(--hairline)] pt-3">
          {risky.map((r) => (
            <p key={r.taskId} className="flex flex-wrap items-center gap-2 text-xs">
              <RiskBadge risk={r} />
              <span className="font-medium">{r.title}</span>
              <span className="text-stone-500 dark:text-stone-400">
                due {dayTime(r.due, tz)} · ≈{minutesText(r.remainingMin)} left, {minutesText(r.freeBeforeMin)} free before
              </span>
            </p>
          ))}
          {data.wontFit
            .filter((u) => !u.taskId || !risky.some((r) => r.taskId === u.taskId))
            .map((u) => (
              <p key={`${u.date}-${u.key}`} className="flex flex-wrap items-center gap-2 text-xs">
                <Badge tone="bad">
                  <AlertTriangle className="size-3" />
                  won't fit
                </Badge>
                <span className="font-medium">{u.title}</span>
                <span className="text-stone-500 dark:text-stone-400">≈{minutesText(u.minutes)} · {u.reason}</span>
              </p>
            ))}
        </div>
      )}
    </Card>
  );
}
