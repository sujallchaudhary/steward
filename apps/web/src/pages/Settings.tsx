import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Save } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, Card, CardTitle, ErrorNote, Input, PageHeader, Spinner, Textarea } from "../components/ui.tsx";
import { type Rhythm, type Settings as S, type SettingsResponse, api } from "../lib/api.ts";
import { hhmm } from "../lib/format.ts";
import { ConfigForm } from "../components/ConfigForm.tsx";
import { ReflectiveSettings } from "../components/Reflective.tsx";
import { WorkHours } from "../components/WorkHours.tsx";

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-sm font-medium">{label}</span>
      {hint && <span className="block text-xs text-stone-500 dark:text-stone-400">{hint}</span>}
      <div className="mt-1.5">{children}</div>
    </label>
  );
}

/** "learned: 13:10, 40 min (from 12 days)" or what's assumed until there's enough data. */
function rhythmHints(r: Rhythm | undefined) {
  if (!r) return { lunch: undefined, end: undefined };
  const l = r.learned.lunch;
  const e = r.learned.workEnd;
  return {
    lunch: l ? `${l.source === "calendar" ? "from your calendar" : "learned"}: ${hhmm(l.start)}, ${l.minutes} min (${l.days} days)` : "not enough data yet; default 12:30, 45 min",
    end: e ? `learned: ${hhmm(e.minute)} (${e.days} weekdays)` : "not enough data yet; default an hour before sleep",
  };
}

function ClearButton({ show, onClear }: { show: boolean; onClear: () => void }) {
  if (!show) return null;
  return (
    <Button type="button" variant="ghost" size="sm" onClick={onClear}>
      Use learned
    </Button>
  );
}

export function Settings() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["settings"], queryFn: () => api.get<SettingsResponse>("/api/settings") });
  const [tz, setTz] = useState("");
  const [s, setS] = useState<S | null>(null);
  const [manual, setManual] = useState("");
  useEffect(() => {
    if (data) {
      setTz(data.timezone);
      setS(data.settings);
      setManual(data.manualMd);
    }
  }, [data]);
  const save = useMutation({
    mutationFn: () => api.patch<SettingsResponse>("/api/settings", { timezone: tz, settings: s, manualMd: manual }),
    onSuccess: () => qc.invalidateQueries(),
  });
  if (isLoading || !s) return error ? <ErrorNote error={error} /> : <Spinner />;
  const time = (k: keyof Pick<S, "wakeTime" | "sleepTime" | "morningBriefTime" | "eveningCheckoutTime" | "weeklyReviewTime">) => (
    <Input type="time" value={s[k]} onChange={(e) => setS({ ...s, [k]: e.target.value })} />
  );

  return (
    <>
      <PageHeader
        title="Settings"
        subtitle="Your rhythm, when Steward may interrupt you, and what it knows about you."
        actions={
          <Button variant="primary" onClick={() => save.mutate()} loading={save.isPending}>
            <Save className="size-4" /> Save
          </Button>
        }
      />
      <ErrorNote error={save.error} />
      {save.isSuccess && <p className="mb-4 text-sm text-emerald-700 dark:text-emerald-400">Saved. Ritual times take effect within 15 minutes.</p>}
      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardTitle>Daily rhythm</CardTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Timezone" hint="IANA name, e.g. Asia/Kolkata">
              <Input value={tz} onChange={(e) => setTz(e.target.value)} list="tz-list" />
              <datalist id="tz-list">
                {Intl.supportedValuesOf("timeZone").map((z) => <option key={z} value={z} />)}
              </datalist>
            </Field>
            <Field label="Week starts on">
              <select className="h-9 w-full rounded-lg bg-white px-3 text-sm ring-1 ring-stone-200 dark:bg-stone-900 dark:ring-stone-700" value={s.weekStartsOn} onChange={(e) => setS({ ...s, weekStartsOn: Number(e.target.value) as 0 | 1 })}>
                <option value={1}>Monday</option>
                <option value={0}>Sunday</option>
              </select>
            </Field>
            <Field label="Usually wake up">{time("wakeTime")}</Field>
            <Field label="Usually sleep">{time("sleepTime")}</Field>
            <Field label="Morning brief">{time("morningBriefTime")}</Field>
            <Field label="Evening check-out">{time("eveningCheckoutTime")}</Field>
            <Field label="Weekly review day">
              <select className="h-9 w-full rounded-lg bg-white px-3 text-sm ring-1 ring-stone-200 dark:bg-stone-900 dark:ring-stone-700" value={s.weeklyReviewDay} onChange={(e) => setS({ ...s, weeklyReviewDay: Number(e.target.value) })}>
                {["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((d, i) => <option key={d} value={i}>{d}</option>)}
              </select>
            </Field>
            <Field label="Weekly review time">
              <Input type="time" value={s.weeklyReviewTime} onChange={(e) => setS({ ...s, weeklyReviewTime: e.target.value })} />
            </Field>
            <Field label="Discovery digest day">
              <select className="h-9 w-full rounded-lg bg-white px-3 text-sm ring-1 ring-stone-200 dark:bg-stone-900 dark:ring-stone-700" value={s.digestDay} onChange={(e) => setS({ ...s, digestDay: Number(e.target.value) })}>
                {["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((d, i) => <option key={d} value={i}>{d}</option>)}
              </select>
            </Field>
            <Field label="Discovery digest time">
              <Input type="time" value={s.digestTime} onChange={(e) => setS({ ...s, digestTime: e.target.value })} />
            </Field>
          </div>
        </Card>
        <Card>
          <CardTitle>Interruptions</CardTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Quiet hours start" hint="Nothing routine is sent between these times">
              <Input type="time" value={s.quietHours.start} onChange={(e) => setS({ ...s, quietHours: { ...s.quietHours, start: e.target.value } })} />
            </Field>
            <Field label="Quiet hours end">
              <Input type="time" value={s.quietHours.end} onChange={(e) => setS({ ...s, quietHours: { ...s.quietHours, end: e.target.value } })} />
            </Field>
            <Field label="Unprompted messages per day" hint="Urgent, high-impact items can exceed this">
              <Input type="number" min={0} max={10} value={s.nudgeBudget} onChange={(e) => setS({ ...s, nudgeBudget: Number(e.target.value) })} />
            </Field>
          </div>
          <p className="mt-4 text-xs text-stone-500 dark:text-stone-400">
            Focus, breaks and "off" also hold back messages. Use /focus, /break or /pause in Telegram.
          </p>
        </Card>
        <Card>
          <CardTitle>Timetable rhythm</CardTitle>
          <p className="mb-3 text-sm text-stone-500 dark:text-stone-400">
            Steward learns when you break for lunch and when focused work stops from your tracked activity and calendar. Set a time only to override it.
          </p>
          {(() => {
            const hint = rhythmHints(data?.rhythm);
            return (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Lunch starts" hint={hint.lunch}>
                  <div className="flex items-center gap-2">
                    <Input type="time" value={s.lunchStart ?? ""} onChange={(e) => setS({ ...s, lunchStart: e.target.value || null })} />
                    <ClearButton show={Boolean(s.lunchStart)} onClear={() => setS({ ...s, lunchStart: null })} />
                  </div>
                </Field>
                <Field label="Lunch length (min)" hint="Empty = learned">
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      min={10}
                      max={180}
                      placeholder={data?.rhythm.learned.lunch ? String(data.rhythm.learned.lunch.minutes) : "45"}
                      value={s.lunchMinutes ?? ""}
                      onChange={(e) => setS({ ...s, lunchMinutes: e.target.value === "" ? null : Number(e.target.value) })}
                    />
                    <ClearButton show={s.lunchMinutes != null} onClear={() => setS({ ...s, lunchMinutes: null })} />
                  </div>
                </Field>
                <Field label="Work ends" hint={hint.end}>
                  <div className="flex items-center gap-2">
                    <Input type="time" value={s.workEndTime ?? ""} onChange={(e) => setS({ ...s, workEndTime: e.target.value || null })} />
                    <ClearButton show={Boolean(s.workEndTime)} onClear={() => setS({ ...s, workEndTime: null })} />
                  </div>
                </Field>
                <Field label="Free after meetings (min)" hint="Kept clear after each calendar event; 0 = just a 5-min margin">
                  <Input
                    type="number"
                    min={0}
                    max={60}
                    value={s.postMeetingBufferMin ?? 10}
                    onChange={(e) => setS({ ...s, postMeetingBufferMin: Math.min(60, Math.max(0, Math.round(Number(e.target.value) || 0))) })}
                  />
                </Field>
                <div className="sm:col-span-2">
                  <span className="text-sm font-medium">Working hours</span>
                  <span className="mb-1.5 block text-xs text-stone-500 dark:text-stone-400">Priorities and tasks stay inside these; learning and habits don't. Off = no work that day.</span>
                  <WorkHours value={s.workHours} onChange={(workHours) => setS({ ...s, workHours })} />
                </div>
              </div>
            );
          })()}
        </Card>
        <Card>
          <CardTitle>Spaced recall</CardTitle>
          <p className="mb-3 text-sm text-stone-500 dark:text-stone-400">
            Recall cards from your takeaways. The weakest cards come first; the rest wait for the next day.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Reviews per day" hint="Across /quiz, the evening offer and the Learning page">
              <Input
                type="number"
                min={1}
                max={100}
                value={s.recallDailyCap ?? 10}
                onChange={(e) => setS({ ...s, recallDailyCap: Number(e.target.value) })}
                onBlur={() => setS({ ...s, recallDailyCap: Math.min(100, Math.max(1, Math.round(s.recallDailyCap || 10))) })}
              />
            </Field>
            <Field label="Target recall (%)" hint="80-97. Higher means more reviews; 90 suits most people">
              <Input
                type="number"
                min={80}
                max={97}
                step={1}
                value={Math.round((s.recallRetention ?? 0.9) * 100)}
                onChange={(e) => setS({ ...s, recallRetention: Number(e.target.value) / 100 })}
                onBlur={() => setS({ ...s, recallRetention: Math.min(97, Math.max(80, Math.round((s.recallRetention || 0.9) * 100))) / 100 })}
              />
            </Field>
          </div>
        </Card>
        <ReflectiveSettings s={s} setS={setS} />
        <Card>
          <CardTitle>AI spending limits</CardTitle>
          <p className="text-sm text-stone-500 dark:text-stone-400">
            Caps on estimated Claude spend per day. Saved separately, and applied immediately.
          </p>
          <ConfigForm section="limits" submitLabel="Save limits" />
        </Card>
        <Card className="lg:col-span-2">
          <CardTitle>Manual of Me</CardTitle>
          <p className="mb-3 text-sm text-stone-500 dark:text-stone-400">
            What Steward knows about you: routines, preferences, what derails you, how direct to be. It's included in every conversation, so keep it accurate.
          </p>
          <Textarea rows={14} className="font-mono text-[13px]" value={manual} onChange={(e) => setManual(e.target.value)} />
        </Card>
      </div>
    </>
  );
}
