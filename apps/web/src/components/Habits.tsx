import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Pause, Pencil, Play, Repeat } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, Select, Spinner, cn } from "./ui.tsx";
import { type Habit, type WeekdayCode, api } from "../lib/api.ts";

const WEEK: Array<[WeekdayCode, string, string]> = [
  ["MO", "M", "Mon"],
  ["TU", "T", "Tue"],
  ["WE", "W", "Wed"],
  ["TH", "T", "Thu"],
  ["FR", "F", "Fri"],
  ["SA", "S", "Sat"],
  ["SU", "S", "Sun"],
];
const WEEKDAYS: WeekdayCode[] = ["MO", "TU", "WE", "TH", "FR"];

/** The day rule as a set of weekday codes (mirrors core/planning/habits.ts). */
function daysToSet(days: string): Set<WeekdayCode> {
  if (days === "daily") return new Set(WEEK.map(([c]) => c));
  if (days === "weekdays") return new Set(WEEKDAYS);
  return new Set(days.replace(/^weekly:/, "").split(",") as WeekdayCode[]);
}
function setToDays(set: Set<WeekdayCode>): string {
  if (set.size === 7) return "daily";
  if (set.size === 5 && WEEKDAYS.every((d) => set.has(d))) return "weekdays";
  return `weekly:${WEEK.map(([c]) => c).filter((c) => set.has(c)).join(",")}`;
}
function describeDays(days: string): string {
  if (days === "daily") return "every day";
  if (days === "weekdays") return "weekdays";
  if (days === "weekly:SA,SU") return "weekends";
  const set = daysToSet(days);
  return WEEK.filter(([c]) => set.has(c)).map(([, , name]) => name).join(", ");
}

interface Draft {
  title: string;
  days: Set<WeekdayCode>;
  idealTime: string;
  windowStart: string;
  windowEnd: string;
  minMin: number;
  maxMin: number;
  energy: Habit["energy"];
}
const emptyDraft = (): Draft => ({ title: "", days: new Set(WEEK.map(([c]) => c)), idealTime: "", windowStart: "", windowEnd: "", minMin: 20, maxMin: 30, energy: "medium" });
const draftOf = (h: Habit): Draft => ({
  title: h.title,
  days: daysToSet(h.days),
  idealTime: h.idealTime ?? "",
  windowStart: h.windowStart ?? "",
  windowEnd: h.windowEnd ?? "",
  minMin: h.minMin,
  maxMin: h.maxMin,
  energy: h.energy,
});
const bodyOf = (d: Draft) => ({
  title: d.title.trim(),
  days: setToDays(d.days),
  idealTime: d.idealTime || null,
  windowStart: d.windowStart || null,
  windowEnd: d.windowEnd || null,
  minMin: d.minMin,
  maxMin: d.maxMin,
  energy: d.energy,
});

function HabitForm({ initial, submitLabel, pending, onSubmit, onCancel }: { initial: Draft; submitLabel: string; pending: boolean; onSubmit: (d: Draft) => void; onCancel?: () => void }) {
  const [d, setD] = useState<Draft>(initial);
  const toggle = (c: WeekdayCode) => {
    const next = new Set(d.days);
    if (next.has(c)) next.delete(c);
    else next.add(c);
    if (next.size) setD({ ...d, days: next });
  };
  const label = "mb-1 block text-[11px] font-medium text-stone-500 dark:text-stone-400";
  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (d.title.trim()) onSubmit(d);
      }}
    >
      <div className="grid gap-2 md:grid-cols-[2fr_auto]">
        <Input placeholder="New habit, e.g. Run" aria-label="Habit" value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} />
        <div className="flex gap-1" role="group" aria-label="Days">
          {WEEK.map(([c, short, name]) => (
            <button
              key={c}
              type="button"
              title={name}
              aria-pressed={d.days.has(c)}
              onClick={() => toggle(c)}
              className={cn(
                "size-9 rounded-[10px] text-xs font-medium ring-1 ring-[var(--hairline)] transition",
                d.days.has(c) ? "bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-950 dark:text-emerald-300 dark:ring-emerald-900" : "text-stone-500 hover:bg-stone-50 dark:hover:bg-stone-800",
              )}
            >
              {short}
            </button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <label>
          <span className={label}>Ideal time</span>
          <Input type="time" value={d.idealTime} onChange={(e) => setD({ ...d, idealTime: e.target.value })} />
        </label>
        <label>
          <span className={label}>Not before</span>
          <Input type="time" value={d.windowStart} onChange={(e) => setD({ ...d, windowStart: e.target.value })} />
        </label>
        <label>
          <span className={label}>Done by</span>
          <Input type="time" value={d.windowEnd} onChange={(e) => setD({ ...d, windowEnd: e.target.value })} />
        </label>
        <label>
          <span className={label}>Min minutes</span>
          <Input type="number" min={5} max={240} value={d.minMin} onChange={(e) => setD({ ...d, minMin: Number(e.target.value) })} />
        </label>
        <label>
          <span className={label}>Max minutes</span>
          <Input type="number" min={5} max={240} value={d.maxMin} onChange={(e) => setD({ ...d, maxMin: Number(e.target.value) })} />
        </label>
        <label>
          <span className={label}>Energy</span>
          <Select value={d.energy} onChange={(e) => setD({ ...d, energy: e.target.value as Habit["energy"] })}>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </Select>
        </label>
      </div>
      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button variant="primary" type="submit" loading={pending} disabled={!d.title.trim()}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

/**
 * Habits (Goals page): soft recurring blocks. On their days Steward fits them in near the ideal time,
 * shortens them toward the minimum when the day is full, and skips them quietly when there's no room.
 */
export function Habits() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["habits"], queryFn: () => api.get<Habit[]>("/api/habits") });
  const [formKey, setFormKey] = useState(0);
  const [editing, setEditing] = useState<string | null>(null);
  const done = () => qc.invalidateQueries();
  const create = useMutation({
    mutationFn: (d: Draft) => api.post<Habit>("/api/habits", bodyOf(d)),
    onSuccess: () => {
      setFormKey((k) => k + 1);
      void done();
    },
  });
  const update = useMutation({
    mutationFn: (v: { id: string; body: Partial<ReturnType<typeof bodyOf>> & { active?: boolean } }) => api.patch<Habit>(`/api/habits/${v.id}`, v.body),
    onSuccess: () => {
      setEditing(null);
      void done();
    },
  });
  const archive = useMutation({ mutationFn: (id: string) => api.post<Habit>(`/api/habits/${id}/archive`), onSuccess: done });

  return (
    <Card className="mt-8">
      <CardTitle icon={<Repeat className="size-4 text-emerald-600" />}>Habits</CardTitle>
      <p className="mb-4 text-sm text-stone-500 dark:text-stone-400">
        Recurring time for yourself. On its days a habit goes near its ideal time, gets shorter when the day is full, and is skipped quietly when there's no room. Priorities and deadlines come first. No streaks.
      </p>
      <HabitForm key={formKey} initial={emptyDraft()} submitLabel="Add habit" pending={create.isPending} onSubmit={(d) => create.mutate(d)} />
      <ErrorNote error={create.error ?? update.error ?? archive.error} />
      <div className="mt-5 space-y-2">
        {isLoading ? (
          <Spinner />
        ) : error ? (
          <ErrorNote error={error} />
        ) : !data?.length ? (
          <Empty>No habits yet. Add one above, or tell Steward "I want to run 30 minutes on weekday mornings".</Empty>
        ) : (
          data.map((h) =>
            editing === h.id ? (
              <div key={h.id} className="rounded-xl bg-stone-50 p-3 dark:bg-stone-900">
                <HabitForm initial={draftOf(h)} submitLabel="Save" pending={update.isPending} onSubmit={(d) => update.mutate({ id: h.id, body: bodyOf(d) })} onCancel={() => setEditing(null)} />
              </div>
            ) : (
              <div key={h.id} className={cn("flex flex-wrap items-center gap-2 rounded-xl bg-stone-50 px-3 py-2.5 dark:bg-stone-900", !h.active && "opacity-60")}>
                <span className="font-medium">{h.title}</span>
                <Badge tone="good">{describeDays(h.days)}</Badge>
                {h.idealTime && <Badge>ideal {h.idealTime}</Badge>}
                {(h.windowStart || h.windowEnd) && (
                  <Badge>
                    {h.windowStart ?? "wake"}–{h.windowEnd ?? "bedtime"}
                  </Badge>
                )}
                <Badge>{h.minMin === h.maxMin ? `${h.maxMin} min` : `${h.minMin}–${h.maxMin} min`}</Badge>
                <Badge>{h.energy} energy</Badge>
                {!h.active && <Badge tone="warn">paused</Badge>}
                <span className="ml-auto flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEditing(h.id)} aria-label={`Edit ${h.title}`}>
                    <Pencil className="size-3.5" /> Edit
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => update.mutate({ id: h.id, body: { active: !h.active } })} aria-label={`${h.active ? "Pause" : "Resume"} ${h.title}`}>
                    {h.active ? <Pause className="size-3.5" /> : <Play className="size-3.5" />} {h.active ? "Pause" : "Resume"}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => archive.mutate(h.id)} aria-label={`Archive ${h.title}`}>
                    <Archive className="size-3.5" /> Archive
                  </Button>
                </span>
              </div>
            ),
          )
        )}
      </div>
    </Card>
  );
}
