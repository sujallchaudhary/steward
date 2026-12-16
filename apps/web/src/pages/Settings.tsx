import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Save } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, Card, CardTitle, ErrorNote, Input, PageHeader, Spinner, Textarea } from "../components/ui.tsx";
import { type Settings as S, type SettingsResponse, api } from "../lib/api.ts";
import { ConfigForm } from "../components/ConfigForm.tsx";

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-sm font-medium">{label}</span>
      {hint && <span className="block text-xs text-stone-500 dark:text-stone-400">{hint}</span>}
      <div className="mt-1.5">{children}</div>
    </label>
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
