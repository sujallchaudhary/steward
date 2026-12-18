import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Pause, Pencil, Play, Plus, Repeat } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button as UIButton } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, Spinner, cn } from "./ui.tsx";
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

function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={cn("grid gap-1.5", className)}>
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function HabitForm({ initial, submitLabel, pending, onSubmit, onCancel }: { initial: Draft; submitLabel: string; pending: boolean; onSubmit: (d: Draft) => void; onCancel?: () => void }) {
  const [d, setD] = useState<Draft>(initial);
  const field = "h-8 text-[13px]";
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (d.title.trim()) onSubmit(d);
      }}
    >
      <div className="grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
        <Field label="Habit">
          <Input className={field} placeholder="e.g. Run, Read, Stretch" value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} />
        </Field>
        <div className="grid gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">Days</span>
          <ToggleGroup
            type="multiple"
            variant="outline"
            size="sm"
            aria-label="Days"
            value={WEEK.map(([c]) => c).filter((c) => d.days.has(c))}
            onValueChange={(v) => v.length && setD({ ...d, days: new Set(v as WeekdayCode[]) })}
          >
            {WEEK.map(([c, short, name]) => (
              <ToggleGroupItem
                key={c}
                value={c}
                title={name}
                aria-label={name}
                className="h-8 w-9 bg-background px-0 text-xs text-muted-foreground hover:text-foreground data-[state=on]:bg-brand-soft data-[state=on]:font-semibold data-[state=on]:text-brand dark:bg-transparent"
              >
                {short}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Field label="Ideal time">
          <Input className={cn(field, "tabular font-mono")} type="time" value={d.idealTime} onChange={(e) => setD({ ...d, idealTime: e.target.value })} />
        </Field>
        <Field label="Not before">
          <Input className={cn(field, "tabular font-mono")} type="time" value={d.windowStart} onChange={(e) => setD({ ...d, windowStart: e.target.value })} />
        </Field>
        <Field label="Done by">
          <Input className={cn(field, "tabular font-mono")} type="time" value={d.windowEnd} onChange={(e) => setD({ ...d, windowEnd: e.target.value })} />
        </Field>
        <Field label="Min minutes">
          <Input className={cn(field, "tabular")} type="number" min={5} max={240} value={d.minMin} onChange={(e) => setD({ ...d, minMin: Number(e.target.value) })} />
        </Field>
        <Field label="Max minutes">
          <Input className={cn(field, "tabular")} type="number" min={5} max={240} value={d.maxMin} onChange={(e) => setD({ ...d, maxMin: Number(e.target.value) })} />
        </Field>
        <Field label="Energy">
          <Select value={d.energy} onValueChange={(v) => setD({ ...d, energy: v as Habit["energy"] })}>
            <SelectTrigger size="sm" className="w-full text-[13px]" aria-label="Energy">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="low">Low</SelectItem>
              <SelectItem value="medium">Medium</SelectItem>
              <SelectItem value="high">High</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button variant="primary" size="sm" type="submit" loading={pending} disabled={!d.title.trim()}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** Seven small squares: which weekdays a habit runs on. */
function DayDots({ days }: { days: string }) {
  const set = daysToSet(days);
  return (
    <span className="hidden items-center gap-0.5 sm:inline-flex" aria-hidden>
      {WEEK.map(([c, short]) => (
        <span
          key={c}
          className={cn(
            "flex size-4 items-center justify-center rounded-[3px] text-[9px] font-semibold",
            set.has(c) ? "bg-muted font-semibold text-foreground" : "text-muted-foreground/40",
          )}
        >
          {short}
        </span>
      ))}
    </span>
  );
}

function IconAction({ label, onClick, children, className }: { label: string; onClick?: () => void; children: ReactNode; className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UIButton variant="ghost" size="icon-xs" onClick={onClick} aria-label={label} className={cn("text-muted-foreground", className)}>
          {children}
        </UIButton>
      </TooltipTrigger>
      <TooltipContent>{label.split(" ")[0]}</TooltipContent>
    </Tooltip>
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
  const [adding, setAdding] = useState(false);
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
  const showForm = adding || (!isLoading && !error && !data?.length);

  return (
    <Card className="mt-6 pb-0">
      <CardTitle
        icon={<Repeat />}
        description="Recurring time for yourself. Placed near its ideal time, shortened when the day is full, skipped quietly when there's no room. Priorities and deadlines come first. No streaks."
        action={
          !showForm && (
            <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
              <Plus className="size-3.5" /> New habit
            </Button>
          )
        }
      >
        Habits
      </CardTitle>
      {showForm && (
        <div className="-mx-5 border-t bg-muted/30 px-5 py-4">
          <HabitForm
            key={formKey}
            initial={emptyDraft()}
            submitLabel="Add habit"
            pending={create.isPending}
            onSubmit={(d) => create.mutate(d)}
            onCancel={data?.length ? () => setAdding(false) : undefined}
          />
        </div>
      )}
      {(create.error ?? update.error ?? archive.error) && (
        <div className="pb-3">
          <ErrorNote error={create.error ?? update.error ?? archive.error} />
        </div>
      )}
      {isLoading ? (
        <Spinner />
      ) : error ? (
        <div className="pb-5">
          <ErrorNote error={error} />
        </div>
      ) : !data?.length ? (
        <div className="-mx-5 border-t">
          <Empty>No habits yet. Add one above, or tell Steward "I want to run 30 minutes on weekday mornings".</Empty>
        </div>
      ) : (
        <ul className="-mx-5 divide-y divide-border/60 border-t">
          {data.map((h) =>
            editing === h.id ? (
              <li key={h.id} className="bg-muted/30 px-5 py-4">
                <HabitForm initial={draftOf(h)} submitLabel="Save" pending={update.isPending} onSubmit={(d) => update.mutate({ id: h.id, body: bodyOf(d) })} onCancel={() => setEditing(null)} />
              </li>
            ) : (
              <li key={h.id} className="group flex min-h-12 items-center gap-4 px-5 py-2.5 transition-colors hover:bg-muted/50">
                <div className={cn("min-w-0 flex-1", !h.active && "opacity-60")}>
                  <p className="flex items-center gap-2 text-sm font-medium">
                    <span className="truncate">{h.title}</span>
                    {!h.active && <Badge tone="warn">Paused</Badge>}
                  </p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                    <span>{sentence(describeDays(h.days))}</span>
                    {h.idealTime && (
                      <>
                        <span aria-hidden>·</span>
                        <span>
                          ideal <span className="tabular font-mono">{h.idealTime}</span>
                        </span>
                      </>
                    )}
                    {(h.windowStart || h.windowEnd) && (
                      <>
                        <span aria-hidden>·</span>
                        <span className="tabular font-mono">
                          {h.windowStart ?? "wake"}–{h.windowEnd ?? "bedtime"}
                        </span>
                      </>
                    )}
                    <span aria-hidden>·</span>
                    <span>{sentence(h.energy)} energy</span>
                  </p>
                </div>
                <DayDots days={h.days} />
                <span className="tabular w-20 shrink-0 text-right font-mono text-xs text-muted-foreground">{h.minMin === h.maxMin ? `${h.maxMin} min` : `${h.minMin}–${h.maxMin} min`}</span>
                <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                  <IconAction label={`Edit ${h.title}`} onClick={() => setEditing(h.id)}>
                    <Pencil />
                  </IconAction>
                  <IconAction label={`${h.active ? "Pause" : "Resume"} ${h.title}`} onClick={() => update.mutate({ id: h.id, body: { active: !h.active } })}>
                    {h.active ? <Pause /> : <Play />}
                  </IconAction>
                  <AlertDialog>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <AlertDialogTrigger asChild>
                          <UIButton variant="ghost" size="icon-xs" aria-label={`Archive ${h.title}`} className="text-muted-foreground hover:text-destructive">
                            <Archive />
                          </UIButton>
                        </AlertDialogTrigger>
                      </TooltipTrigger>
                      <TooltipContent>Archive</TooltipContent>
                    </Tooltip>
                    <AlertDialogContent size="sm">
                      <AlertDialogHeader>
                        <AlertDialogTitle>Archive "{h.title}"?</AlertDialogTitle>
                        <AlertDialogDescription>It stops being scheduled and leaves this list. Its history is kept.</AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction variant="destructive" onClick={() => archive.mutate(h.id)}>
                          Archive
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </span>
              </li>
            ),
          )}
        </ul>
      )}
    </Card>
  );
}
