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

/** Untracked past time vs. the not-yet-happened rest of the day: recessive, neutral fills. */
const UNTRACKED = "bg-muted-foreground/20";
const LATER = "bg-muted";

export function KindLegend({ className }: { className?: string }) {
  return (
    <div className={cn("viz-root flex flex-wrap gap-x-4 gap-y-1 text-xs", className)} style={{ color: "var(--text-secondary)" }}>
      {(Object.keys(KIND_COLOR) as Array<keyof typeof KIND_COLOR>).map((k) => (
        <span key={k} className="flex items-center gap-1.5">
          <span className="size-2 rounded-[2px]" style={{ background: KIND_COLOR[k] }} />
          {KIND_LABEL[k]}
        </span>
      ))}
      <span className="flex items-center gap-1.5">
        <span className={cn("size-2 rounded-[2px]", UNTRACKED)} />
        Untracked
      </span>
    </div>
  );
}

export function DayStrip({ s, from = 6 * 60, to = 24 * 60, nowMinute, className }: { s: ActivitySummary; from?: number; to?: number; nowMinute?: number; className?: string }) {
  const cells = s.slots.filter((c) => c.start >= from && c.start < to);
  const hours = cells.filter((c) => c.start % 180 === 0);
  const pct = (minute: number) => `${((minute - from) / (to - from)) * 100}%`;
  const showNow = nowMinute !== undefined && nowMinute >= from && nowMinute < to;
  return (
    <div className={cn("viz-root", className)}>
      <div className="relative">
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
                className={cn("flex-1 transition-opacity hover:opacity-80", !meta && (future ? LATER : UNTRACKED))}
                style={meta ? { background: KIND_COLOR[meta.kind], opacity: Math.max(0.45, Math.min(1, c.seconds / 600)) } : undefined}
              />
            );
          })}
        </div>
        {showNow && nowMinute !== undefined && (
          <span className="pointer-events-none absolute -inset-y-1 w-px bg-foreground" style={{ left: pct(nowMinute) }} aria-label={`Now, ${hhmm(nowMinute)}`} />
        )}
      </div>
      <div className="relative mt-1.5 h-5">
        {hours.map((c) => (
          <span
            key={c.start}
            className={cn("tabular absolute font-mono text-[10px]", c.start === from ? "translate-x-0" : "-translate-x-1/2")}
            style={{ left: pct(c.start), color: "var(--text-secondary)" }}
          >
            {hhmm(c.start)}
          </span>
        ))}
      </div>
    </div>
  );
}
