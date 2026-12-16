/**
 * The day at a glance: 96 quarter-hour cells colored by the *kind* of activity (productive /
 * neutral / leisure: dataviz slots 1-3, validated all-pairs in both modes), gray when untracked.
 * Category detail lives in the hover text and the breakdown list, so color is never the only cue.
 */
import { type ActivitySummary, CATEGORY_META } from "../lib/api.ts";
import { hhmm } from "../lib/format.ts";
import { cn } from "./ui.tsx";

export const KIND_COLOR = { productive: "var(--series-1)", leisure: "var(--series-2)", neutral: "var(--series-3)" } as const;
export const KIND_LABEL = { productive: "Productive", neutral: "Neutral", leisure: "Leisure" } as const;

export function KindLegend() {
  return (
    <div className="viz-root flex flex-wrap gap-x-4 gap-y-1 text-xs" style={{ color: "var(--text-secondary)" }}>
      {(Object.keys(KIND_COLOR) as Array<keyof typeof KIND_COLOR>).map((k) => (
        <span key={k} className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm" style={{ background: KIND_COLOR[k] }} />
          {KIND_LABEL[k]}
        </span>
      ))}
      <span className="flex items-center gap-1.5">
        <span className="size-2.5 rounded-sm bg-stone-200 dark:bg-stone-700" />
        Untracked
      </span>
    </div>
  );
}

export function DayStrip({ s, from = 6 * 60, to = 24 * 60, nowMinute, className }: { s: ActivitySummary; from?: number; to?: number; nowMinute?: number; className?: string }) {
  const cells = s.slots.filter((c) => c.start >= from && c.start < to);
  const hours = cells.filter((c) => c.start % 180 === 0);
  return (
    <div className={cn("viz-root", className)}>
      <div className="flex h-8 gap-px overflow-hidden rounded-md">
        {cells.map((c) => {
          const meta = c.category ? CATEGORY_META[c.category] : undefined;
          const future = nowMinute !== undefined && c.start > nowMinute;
          const title = `${hhmm(c.start)}–${hhmm(c.start + 15)} · ${meta ? `${meta.label}, ${Math.round(c.seconds / 60)} min` : future ? "later" : "untracked"}`;
          return (
            <div
              key={c.start}
              title={title}
              aria-label={title}
              className={cn("flex-1 transition-opacity hover:opacity-80", !meta && (future ? "bg-stone-100 dark:bg-stone-800/50" : "bg-stone-200 dark:bg-stone-700"))}
              style={meta ? { background: KIND_COLOR[meta.kind], opacity: Math.max(0.45, Math.min(1, c.seconds / 600)) } : undefined}
            />
          );
        })}
      </div>
      <div className="relative mt-1 h-4 text-[10px] tabular-nums" style={{ color: "var(--text-secondary)" }}>
        {hours.map((c) => (
          <span key={c.start} className="absolute -translate-x-1/2" style={{ left: `${((c.start - from) / (to - from)) * 100}%` }}>
            {hhmm(c.start)}
          </span>
        ))}
      </div>
    </div>
  );
}
