/** New / edit schedule: name, instruction, a timing builder, model tier and "only report changes". */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { type AgentSchedule, type NewScheduleInput, tasksApi } from "../../lib/api.ts";
import { TASK_KEYS } from "../../lib/task-live.ts";
import {
  type FormErrors,
  type Repeat,
  type ScheduleForm,
  WEEK_ORDER,
  builderCanExpress,
  emptyScheduleForm,
  formFromSchedule,
  runsPerMonth,
  timingFromForm,
  timingText,
  validateScheduleForm,
  weekdayShort,
} from "../../lib/tasks.ts";
import { Button, ErrorNote, Input, Select, Textarea, cn } from "../ui.tsx";

const REPEATS: Array<{ value: Repeat; label: string }> = [
  { value: "daily", label: "Every day" },
  { value: "weekdays", label: "Every weekday" },
  { value: "weekly", label: "Weekly on…" },
  { value: "monthly", label: "Monthly on day…" },
];

function FieldError({ id, children }: { id: string; children?: string }) {
  if (!children) return null;
  return (
    <p id={id} role="alert" className="text-xs text-danger">
      {children}
    </p>
  );
}

export function ScheduleDialog({ open, onOpenChange, tz, editing }: { open: boolean; onOpenChange: (o: boolean) => void; tz: string; editing?: AgentSchedule | null }) {
  const qc = useQueryClient();
  const uid = useId();
  const [f, setF] = useState<ScheduleForm>(() => emptyScheduleForm(tz));
  const [tried, setTried] = useState(false);
  const [timingTouched, setTimingTouched] = useState(false);

  useEffect(() => {
    if (!open) return;
    setF(editing ? formFromSchedule(editing) : emptyScheduleForm(tz));
    setTried(false);
    setTimingTouched(false);
  }, [open, editing, tz]);

  const set = (patch: Partial<ScheduleForm>, timing = false) => {
    setF((s) => ({ ...s, ...patch }));
    if (timing) setTimingTouched(true);
  };
  const formTz = editing?.tz ?? tz;
  const errors: FormErrors = tried ? validateScheduleForm(f, formTz) : {};
  const valid = Object.keys(validateScheduleForm(f, formTz)).length === 0;
  const preview = safeTiming(f, formTz);

  const save = useMutation({
    mutationFn: () => {
      const timing = timingFromForm(f, formTz);
      const body: NewScheduleInput = { name: f.name.trim(), instruction: f.instruction.trim(), timing, tier: f.tier, reportOnlyChanges: f.reportOnlyChanges };
      if (!editing) return tasksApi.createSchedule(body);
      // Don't rewrite a timing the builder can't show exactly unless it was changed here.
      const { timing: _t, ...rest } = body;
      return tasksApi.updateSchedule(editing.id, timingTouched || builderCanExpress(editing.timing) ? body : rest);
    },
    onSuccess: (s) => {
      toast(editing ? `Saved “${s.name}”` : `Scheduled “${s.name}”`);
      void qc.invalidateQueries({ queryKey: TASK_KEYS.schedules });
      onOpenChange(false);
    },
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (Object.keys(validateScheduleForm(f, formTz)).length === 0) save.mutate();
  };
  const ids = { name: `${uid}-name`, ins: `${uid}-ins`, date: `${uid}-date`, time: `${uid}-time`, repeat: `${uid}-repeat`, day: `${uid}-day`, roc: `${uid}-roc` };
  const err = (k: keyof FormErrors) => (errors[k] ? `${uid}-${k}-err` : undefined);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{editing ? "Edit schedule" : "New schedule"}</DialogTitle>
          <DialogDescription>Steward does this in the background at the times you pick and posts the result in chat.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor={ids.name}>Name</Label>
            <Input id={ids.name} value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="Attendance check" maxLength={120} aria-invalid={Boolean(errors.name)} aria-describedby={err("name")} autoFocus />
            <FieldError id={`${uid}-name-err`}>{errors.name}</FieldError>
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor={ids.ins}>What should Steward do?</Label>
            <Textarea
              id={ids.ins}
              rows={4}
              value={f.instruction}
              onChange={(e) => set({ instruction: e.target.value })}
              placeholder="Open Hajiri, read my attendance per subject and tell me which classes I must attend tomorrow to stay above 75%."
              aria-invalid={Boolean(errors.instruction)}
              aria-describedby={err("instruction")}
            />
            <FieldError id={`${uid}-instruction-err`}>{errors.instruction}</FieldError>
          </div>

          <fieldset className="grid gap-3 rounded-lg border p-3">
            <legend className="px-1 text-sm font-medium">When</legend>
            <ToggleGroup type="single" variant="outline" size="sm" value={f.kind} onValueChange={(v) => v && set({ kind: v as ScheduleForm["kind"] }, true)} aria-label="How often" className="w-full sm:w-auto">
              <ToggleGroupItem value="recurring" className="flex-1 px-3 sm:flex-none">
                Recurring
              </ToggleGroupItem>
              <ToggleGroupItem value="once" className="flex-1 px-3 sm:flex-none">
                One time
              </ToggleGroupItem>
            </ToggleGroup>

            {f.kind === "once" ? (
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor={ids.date} className="text-xs text-muted-foreground">
                    Date
                  </Label>
                  <Input id={ids.date} type="date" value={f.date} onChange={(e) => set({ date: e.target.value }, true)} aria-invalid={Boolean(errors.date)} aria-describedby={err("date")} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={ids.time} className="text-xs text-muted-foreground">
                    Time
                  </Label>
                  <Input id={ids.time} type="time" value={f.time} onChange={(e) => set({ time: e.target.value }, true)} aria-invalid={Boolean(errors.time)} aria-describedby={err("time")} />
                </div>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-[minmax(0,1fr)_7.5rem] gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
                  <div className="grid gap-1.5">
                    <Label htmlFor={ids.repeat} className="text-xs text-muted-foreground">
                      Repeat
                    </Label>
                    <Select id={ids.repeat} value={f.repeat} onChange={(e) => set({ repeat: e.target.value as Repeat }, true)}>
                      {REPEATS.map((r) => (
                        <option key={r.value} value={r.value}>
                          {r.label}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor={ids.time} className="text-xs text-muted-foreground">
                      At
                    </Label>
                    <Input id={ids.time} type="time" value={f.time} onChange={(e) => set({ time: e.target.value }, true)} aria-invalid={Boolean(errors.time)} aria-describedby={err("time")} />
                  </div>
                </div>
                {f.repeat === "weekly" && (
                  <div className="grid gap-1.5">
                    <span className="text-xs text-muted-foreground" id={`${uid}-days`}>
                      On
                    </span>
                    <ToggleGroup
                      type="multiple"
                      variant="outline"
                      size="sm"
                      spacing={1}
                      value={f.weekdays.map(String)}
                      onValueChange={(v) => set({ weekdays: v.map(Number) }, true)}
                      aria-labelledby={`${uid}-days`}
                      aria-describedby={err("weekdays")}
                      className="flex-wrap"
                    >
                      {WEEK_ORDER.map((d) => (
                        <ToggleGroupItem key={d} value={String(d)} className="min-w-11 px-2 data-[state=on]:border-brand/40 data-[state=on]:bg-brand-soft data-[state=on]:text-brand">
                          {weekdayShort(d)}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  </div>
                )}
                {f.repeat === "monthly" && (
                  <div className="grid gap-1.5">
                    <Label htmlFor={ids.day} className="text-xs text-muted-foreground">
                      Day of the month
                    </Label>
                    <Select id={ids.day} className="w-40" value={String(f.monthDay)} onChange={(e) => set({ monthDay: e.target.value === "last" ? "last" : Number(e.target.value) }, true)}>
                      {Array.from({ length: 31 }, (_, i) => (
                        <option key={i + 1} value={i + 1}>
                          {i + 1}
                        </option>
                      ))}
                      <option value="last">Last day</option>
                    </Select>
                  </div>
                )}
              </>
            )}
            <FieldError id={`${uid}-date-err`}>{errors.date}</FieldError>
            <FieldError id={`${uid}-time-err`}>{errors.time}</FieldError>
            <FieldError id={`${uid}-weekdays-err`}>{errors.weekdays}</FieldError>
            <FieldError id={`${uid}-monthDay-err`}>{errors.monthDay}</FieldError>
            {editing && !builderCanExpress(editing.timing) && !timingTouched && (
              <p className="text-xs text-muted-foreground">Now: {timingText(editing.timing, editing.tz)}. It stays as it is unless you change it here.</p>
            )}
            {preview && (!editing || timingTouched || builderCanExpress(editing.timing)) && (
              <p className="text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{timingText(preview, formTz)}</span>
                {preview.kind === "recurring" && ` · about ${Math.round(runsPerMonth(preview))} runs a month`} · {formTz}
              </p>
            )}
          </fieldset>

          <div className="grid gap-1.5">
            <span className="text-sm font-medium" id={`${uid}-tier`}>
              Model
            </span>
            <ToggleGroup type="single" variant="outline" size="sm" value={f.tier} onValueChange={(v) => v && set({ tier: v as ScheduleForm["tier"] })} aria-labelledby={`${uid}-tier`} className="w-full sm:w-auto">
              <ToggleGroupItem value="fast" className="flex-1 px-3 sm:flex-none">
                Fast model
              </ToggleGroupItem>
              <ToggleGroupItem value="main" className="flex-1 px-3 sm:flex-none">
                Main model
              </ToggleGroupItem>
            </ToggleGroup>
            <p className="text-xs text-muted-foreground">{f.tier === "fast" ? "Cheaper and quicker. Good for checks and summaries." : "Better judgement for research, comparisons and tricky sites. Costs more."}</p>
          </div>

          <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
            <div className="min-w-0">
              <Label htmlFor={ids.roc} className="leading-snug">Only tell me when something changes</Label>
              <p className="mt-0.5 text-xs text-muted-foreground">Steward compares each result with the last one it reported and stays quiet when nothing changed.</p>
            </div>
            <Switch id={ids.roc} checked={f.reportOnlyChanges} onCheckedChange={(v) => set({ reportOnlyChanges: v })} />
          </div>

          <ErrorNote error={save.error} />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={save.isPending} className={cn(tried && !valid && "opacity-80")}>
              {editing ? "Save changes" : "Create schedule"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function safeTiming(f: ScheduleForm, tz: string) {
  try {
    if (!/^\d\d:\d\d$/.test(f.time) || (f.kind === "once" && !/^\d{4}-\d\d-\d\d$/.test(f.date))) return null;
    if (f.kind === "recurring" && f.repeat === "weekly" && f.weekdays.length === 0) return null;
    return timingFromForm(f, tz);
  } catch {
    return null;
  }
}
