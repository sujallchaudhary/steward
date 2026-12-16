import { Input, Select } from "./ui.tsx";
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
    <div className="space-y-1.5">
      {DAYS.map(([code, label]) => {
        const h = hours[code];
        const mode = h === undefined ? "learned" : h === null ? "off" : "hours";
        return (
          <div key={code} className="grid grid-cols-[6.5rem_7rem_1fr] items-center gap-2">
            <span className="text-sm">{label}</span>
            <Select
              aria-label={`${label} working hours`}
              value={mode}
              onChange={(e) => set(code, e.target.value === "learned" ? undefined : e.target.value === "off" ? null : { start: "09:00", end: "17:00" })}
            >
              <option value="learned">Learned</option>
              <option value="hours">Hours</option>
              <option value="off">Off</option>
            </Select>
            {h ? (
              <div className="flex items-center gap-1.5">
                <Input type="time" aria-label={`${label} start`} value={h.start} onChange={(e) => set(code, { ...h, start: e.target.value })} />
                <span className="text-stone-400">–</span>
                <Input type="time" aria-label={`${label} end`} value={h.end} onChange={(e) => set(code, { ...h, end: e.target.value })} />
              </div>
            ) : (
              <span className="text-xs text-stone-500 dark:text-stone-400">{h === null ? "No work scheduled" : "Wake time to your usual end of day"}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
