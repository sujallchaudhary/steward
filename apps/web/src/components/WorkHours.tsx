import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Input, cn } from "./ui.tsx";
import type { Settings, WeekdayCode } from "../lib/api.ts";

const DAYS: Array<[WeekdayCode, string]> = [
  ["MO", "Monday"],
  ["TU", "Tuesday"],
  ["WE", "Wednesday"],
  ["TH", "Thursday"],
  ["FR", "Friday"],
  ["SA", "Saturday"],
  ["SU", "Sunday"],
];
type Hours = NonNullable<Settings["workHours"]>;
type Mode = "learned" | "hours" | "off";

/**
 * Per-weekday working hours (Settings → Timetable rhythm). "Learned" leaves the day out (wake time →
 * learned end of day), "Hours" bounds work items to a start/end, "Off" means no work items that day.
 */
export function WorkHours({ value, onChange }: { value: Settings["workHours"]; onChange: (v: Hours | null) => void }) {
  const hours: Hours = value ?? {};
  const set = (code: WeekdayCode, v: { start: string; end: string } | null | undefined) => {
    const next: Hours = { ...hours };
    if (v === undefined) delete next[code];
    else next[code] = v;
    onChange(Object.keys(next).length ? next : null);
  };
  return (
    <div className="divide-y overflow-hidden rounded-md border">
      {DAYS.map(([code, label]) => {
        const h = hours[code];
        const mode: Mode = h === undefined ? "learned" : h === null ? "off" : "hours";
        return (
          <div key={code} className="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 sm:flex-nowrap">
            <span className={cn("w-24 shrink-0 text-[13px] font-medium", mode === "off" && "text-muted-foreground")}>{label}</span>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              aria-label={`${label} working hours`}
              value={mode}
              onValueChange={(v: string) => {
                if (!v || v === mode) return;
                set(code, v === "learned" ? undefined : v === "off" ? null : { start: "09:00", end: "17:00" });
              }}
              className="shrink-0"
            >
              <ToggleGroupItem value="learned" className="h-7 px-2.5 text-xs">
                Learned
              </ToggleGroupItem>
              <ToggleGroupItem value="hours" className="h-7 px-2.5 text-xs">
                Hours
              </ToggleGroupItem>
              <ToggleGroupItem value="off" className="h-7 px-2.5 text-xs">
                Off
              </ToggleGroupItem>
            </ToggleGroup>
            {h ? (
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <Input type="time" aria-label={`${label} start`} className="tabular h-8 w-full max-w-32" value={h.start} onChange={(e) => set(code, { ...h, start: e.target.value })} />
                <span className="text-xs text-muted-foreground">to</span>
                <Input type="time" aria-label={`${label} end`} className="tabular h-8 w-full max-w-32" value={h.end} onChange={(e) => set(code, { ...h, end: e.target.value })} />
              </div>
            ) : (
              <span className="min-w-0 flex-1 text-xs text-muted-foreground">{h === null ? "No work scheduled" : "Wake time to your usual end of day"}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
