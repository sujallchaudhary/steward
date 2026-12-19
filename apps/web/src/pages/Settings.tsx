import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RotateCcw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button, ErrorNote, Input, PageHeader, Spinner, Textarea, cn } from "../components/ui.tsx";
import { type Rhythm, type Settings as S, type SettingsResponse, api } from "../lib/api.ts";
import { hhmm } from "../lib/format.ts";
import { ConfigForm, SettingField, SettingsCard } from "../components/ConfigForm.tsx";
import { ReflectiveSettings } from "../components/Reflective.tsx";
import { PeopleSettings } from "../components/PeopleSettings.tsx";
import { WorkHours } from "../components/WorkHours.tsx";
import { UpdatesSettings } from "../components/Updates.tsx";
import { PublicAddressSettings } from "../components/PublicAddress.tsx";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const SECTIONS = [
  { id: "general", label: "General" },
  { id: "rhythm", label: "Daily rhythm" },
  { id: "rituals", label: "Weekly rituals" },
  { id: "interruptions", label: "Interruptions" },
  { id: "timetable", label: "Timetable" },
  { id: "recall", label: "Spaced recall" },
  { id: "reflective", label: "Check-ins" },
  { id: "meetings", label: "People & meetings" },
  { id: "limits", label: "Spending limits" },
  { id: "updates", label: "Updates" },
  { id: "manual", label: "Manual of Me" },
] as const;

/** "learned: 13:10, 40 min (from 12 days)" or what's assumed until there's enough data. */
function rhythmHints(r: Rhythm | undefined) {
  if (!r) return { lunch: undefined, end: undefined };
  const l = r.learned.lunch;
  const e = r.learned.workEnd;
  return {
    lunch: l ? `${l.source === "calendar" ? "From your calendar" : "Learned"}: ${hhmm(l.start)}, ${l.minutes} min (${l.days} days).` : "Not enough data yet; default 12:30, 45 min.",
    end: e ? `Learned: ${hhmm(e.minute)} (${e.days} weekdays).` : "Not enough data yet; default an hour before sleep.",
  };
}

/** Resets an override back to the learned value. */
function ClearButton({ show, onClear }: { show: boolean; onClear: () => void }) {
  if (!show) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="icon" onClick={onClear} aria-label="Use learned" className="text-muted-foreground">
          <RotateCcw className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Use learned</TooltipContent>
    </Tooltip>
  );
}

function DaySelect({ id, value, onChange, days = WEEKDAYS.map((d, i) => [i, d] as const) }: { id: string; value: number; onChange: (v: number) => void; days?: ReadonlyArray<readonly [number, string]> }) {
  return (
    <Select value={String(value)} onValueChange={(v) => onChange(Number(v))}>
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {days.map(([i, d]) => (
          <SelectItem key={i} value={String(i)}>
            {d}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Sticky in-page navigation with the section in view highlighted. */
function SectionNav() {
  const [active, setActive] = useState<string>(SECTIONS[0].id);
  useEffect(() => {
    // The section whose top has passed just under the sticky header is the one being read.
    const onScroll = () => {
      let current: string = SECTIONS[0].id;
      for (const s of SECTIONS) {
        const el = document.getElementById(s.id);
        if (el && el.getBoundingClientRect().top <= 120) current = s.id;
      }
      const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
      setActive(atEnd ? SECTIONS[SECTIONS.length - 1]!.id : current);
    };
    onScroll();
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, { capture: true });
  }, []);
  return (
    <nav aria-label="Settings sections" className="sticky top-20 hidden w-44 shrink-0 self-start lg:block">
      <ul className="space-y-0.5">
        {SECTIONS.map((s) => (
          <li key={s.id}>
            <button
              type="button"
              onClick={() => {
                setActive(s.id);
                document.getElementById(s.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
              className={cn(
                "w-full rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors",
                active === s.id ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
              )}
            >
              {s.label}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** Key-sorted JSON so edits that end where they started don't count as changes. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
/** Settings with absent and null top-level overrides treated alike. */
const snapshot = (tz: string, s: S, manual: string) => stable({ tz, manual, s: Object.fromEntries(Object.entries(s).filter(([, v]) => v != null)) });

function Grid({ children }: { children: ReactNode }) {
  return <div className="grid gap-x-5 gap-y-5 sm:grid-cols-2">{children}</div>;
}

export function Settings() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["settings"], queryFn: () => api.get<SettingsResponse>("/api/settings") });
  const [tz, setTz] = useState("");
  const [s, setS] = useState<S | null>(null);
  const [manual, setManual] = useState("");
  const reset = () => {
    if (!data) return;
    setTz(data.timezone);
    setS(data.settings);
    setManual(data.manualMd);
  };
  useEffect(reset, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useMutation({
    mutationFn: () => api.patch<SettingsResponse>("/api/settings", { timezone: tz, settings: s, manualMd: manual }),
    onSuccess: () => {
      toast.success("Settings saved", { description: "Ritual times take effect within 15 minutes." });
      return qc.invalidateQueries();
    },
  });
  if (isLoading || !s || !data) return error ? <ErrorNote error={error} /> : <Spinner />;
  const dirty = snapshot(tz, s, manual) !== snapshot(data.timezone, data.settings, data.manualMd);

  const time = (k: keyof Pick<S, "wakeTime" | "sleepTime" | "morningBriefTime" | "eveningCheckoutTime" | "weeklyReviewTime" | "digestTime">) => (
    <Input id={`set-${k}`} type="time" className="tabular" value={s[k]} onChange={(e) => setS({ ...s, [k]: e.target.value })} />
  );
  const hint = rhythmHints(data.rhythm);

  return (
    <>
      <PageHeader title="Settings" subtitle="Your rhythm, when Steward may interrupt you, and what it knows about you." />
      <div className="flex gap-10">
        <SectionNav />
        <div className="min-w-0 max-w-3xl flex-1 space-y-6">
          <SettingsCard id="general" title="General" description="Who you are, where you are, and how your week is laid out.">
            <Grid>
              <SettingField label="Your name" htmlFor="set-name" hint="Shown in the sidebar and used in greetings.">
                <Input id="set-name" value={s.displayName ?? ""} maxLength={60} onChange={(e) => setS({ ...s, displayName: e.target.value })} autoComplete="name" />
              </SettingField>
              <SettingField label="Timezone" htmlFor="set-tz" hint="IANA name, e.g. Asia/Kolkata.">
                <Input id="set-tz" value={tz} onChange={(e) => setTz(e.target.value)} list="tz-list" autoComplete="off" spellCheck={false} />
                <datalist id="tz-list">
                  {Intl.supportedValuesOf("timeZone").map((z) => (
                    <option key={z} value={z} />
                  ))}
                </datalist>
              </SettingField>
              <SettingField label="Week starts on" htmlFor="set-weekstart">
                <DaySelect
                  id="set-weekstart"
                  value={s.weekStartsOn}
                  onChange={(v) => setS({ ...s, weekStartsOn: v as 0 | 1 })}
                  days={[
                    [1, "Monday"],
                    [0, "Sunday"],
                  ]}
                />
              </SettingField>
            </Grid>
          </SettingsCard>

          <PublicAddressSettings id="address" />

          <SettingsCard id="rhythm" title="Daily rhythm" description="When your day starts and ends, and when Steward sends its morning brief and evening check-out." footer="Ritual times take effect within 15 minutes of saving.">
            <Grid>
              <SettingField label="Usually wake up" htmlFor="set-wakeTime">
                {time("wakeTime")}
              </SettingField>
              <SettingField label="Usually sleep" htmlFor="set-sleepTime">
                {time("sleepTime")}
              </SettingField>
              <SettingField label="Morning brief" htmlFor="set-morningBriefTime">
                {time("morningBriefTime")}
              </SettingField>
              <SettingField label="Evening check-out" htmlFor="set-eveningCheckoutTime">
                {time("eveningCheckoutTime")}
              </SettingField>
            </Grid>
          </SettingsCard>

          <SettingsCard id="rituals" title="Weekly rituals" description="The weekly review looks back and plans ahead; the discovery digest suggests what to learn next.">
            <Grid>
              <SettingField label="Weekly review day" htmlFor="set-reviewday">
                <DaySelect id="set-reviewday" value={s.weeklyReviewDay} onChange={(v) => setS({ ...s, weeklyReviewDay: v })} />
              </SettingField>
              <SettingField label="Weekly review time" htmlFor="set-weeklyReviewTime">
                {time("weeklyReviewTime")}
              </SettingField>
              <SettingField label="Discovery digest day" htmlFor="set-digestday">
                <DaySelect id="set-digestday" value={s.digestDay} onChange={(v) => setS({ ...s, digestDay: v })} />
              </SettingField>
              <SettingField label="Discovery digest time" htmlFor="set-digestTime">
                {time("digestTime")}
              </SettingField>
            </Grid>
          </SettingsCard>

          <SettingsCard
            id="interruptions"
            title="Interruptions"
            description="When Steward may message you unprompted, and how often."
            footer={
              <span>
                Focus, breaks and "off" also hold back messages. Use <span className="font-mono text-foreground">/focus</span>, <span className="font-mono text-foreground">/break</span> or{" "}
                <span className="font-mono text-foreground">/pause</span> in Telegram.
              </span>
            }
          >
            <Grid>
              <SettingField label="Quiet hours start" htmlFor="set-quiet-start" hint="Nothing routine is sent between these times.">
                <Input id="set-quiet-start" type="time" className="tabular" value={s.quietHours.start} onChange={(e) => setS({ ...s, quietHours: { ...s.quietHours, start: e.target.value } })} />
              </SettingField>
              <SettingField label="Quiet hours end" htmlFor="set-quiet-end">
                <Input id="set-quiet-end" type="time" className="tabular" value={s.quietHours.end} onChange={(e) => setS({ ...s, quietHours: { ...s.quietHours, end: e.target.value } })} />
              </SettingField>
              <SettingField label="Unprompted messages per day" htmlFor="set-budget" hint="Urgent, high-impact items can exceed this.">
                <Input id="set-budget" type="number" className="tabular" min={0} max={10} value={s.nudgeBudget} onChange={(e) => setS({ ...s, nudgeBudget: Number(e.target.value) })} />
              </SettingField>
            </Grid>
          </SettingsCard>

          <SettingsCard
            id="timetable"
            title="Timetable"
            description="Steward learns when you break for lunch and when focused work stops from your tracked activity and calendar. Set a time only to override it."
          >
            <Grid>
              <SettingField label="Lunch starts" htmlFor="set-lunch" hint={hint.lunch}>
                <div className="flex items-center gap-1.5">
                  <Input id="set-lunch" type="time" className="tabular" value={s.lunchStart ?? ""} onChange={(e) => setS({ ...s, lunchStart: e.target.value || null })} />
                  <ClearButton show={Boolean(s.lunchStart)} onClear={() => setS({ ...s, lunchStart: null })} />
                </div>
              </SettingField>
              <SettingField label="Lunch length (min)" htmlFor="set-lunchmin" hint="Leave empty to use the learned length.">
                <div className="flex items-center gap-1.5">
                  <Input
                    id="set-lunchmin"
                    type="number"
                    className="tabular"
                    min={10}
                    max={180}
                    placeholder={data.rhythm.learned.lunch ? String(data.rhythm.learned.lunch.minutes) : "45"}
                    value={s.lunchMinutes ?? ""}
                    onChange={(e) => setS({ ...s, lunchMinutes: e.target.value === "" ? null : Number(e.target.value) })}
                  />
                  <ClearButton show={s.lunchMinutes != null} onClear={() => setS({ ...s, lunchMinutes: null })} />
                </div>
              </SettingField>
              <SettingField label="Work ends" htmlFor="set-workend" hint={hint.end}>
                <div className="flex items-center gap-1.5">
                  <Input id="set-workend" type="time" className="tabular" value={s.workEndTime ?? ""} onChange={(e) => setS({ ...s, workEndTime: e.target.value || null })} />
                  <ClearButton show={Boolean(s.workEndTime)} onClear={() => setS({ ...s, workEndTime: null })} />
                </div>
              </SettingField>
              <SettingField label="Free after meetings (min)" htmlFor="set-buffer" hint="Kept clear after each calendar event; 0 leaves just a 5-minute margin.">
                <Input
                  id="set-buffer"
                  type="number"
                  className="tabular"
                  min={0}
                  max={60}
                  value={s.postMeetingBufferMin ?? 10}
                  onChange={(e) => setS({ ...s, postMeetingBufferMin: Math.min(60, Math.max(0, Math.round(Number(e.target.value) || 0))) })}
                />
              </SettingField>
            </Grid>
            <div className="mt-6 border-t pt-5">
              <p className="text-[13px] font-medium">Working hours</p>
              <p className="mt-1 mb-3 text-xs text-muted-foreground">Priorities and tasks stay inside these; learning and habits don't. Off means no work that day.</p>
              <WorkHours value={s.workHours} onChange={(workHours) => setS({ ...s, workHours })} />
            </div>
          </SettingsCard>

          <SettingsCard id="recall" title="Spaced recall" description="Recall cards from your takeaways. The weakest cards come first; the rest wait for the next day.">
            <Grid>
              <SettingField label="Reviews per day" htmlFor="set-recallcap" hint="Across /quiz, the evening offer and the Learning page.">
                <Input
                  id="set-recallcap"
                  type="number"
                  className="tabular"
                  min={1}
                  max={100}
                  value={s.recallDailyCap ?? 10}
                  onChange={(e) => setS({ ...s, recallDailyCap: Number(e.target.value) })}
                  onBlur={() => setS({ ...s, recallDailyCap: Math.min(100, Math.max(1, Math.round(s.recallDailyCap || 10))) })}
                />
              </SettingField>
              <SettingField label="Target recall (%)" htmlFor="set-retention" hint="80-97. Higher means more reviews; 90 suits most people.">
                <Input
                  id="set-retention"
                  type="number"
                  className="tabular"
                  min={80}
                  max={97}
                  step={1}
                  value={Math.round((s.recallRetention ?? 0.9) * 100)}
                  onChange={(e) => setS({ ...s, recallRetention: Number(e.target.value) / 100 })}
                  onBlur={() => setS({ ...s, recallRetention: Math.min(97, Math.max(80, Math.round((s.recallRetention || 0.9) * 100))) / 100 })}
                />
              </SettingField>
            </Grid>
          </SettingsCard>

          <ReflectiveSettings id="reflective" s={s} setS={setS} />

          <div id="meetings" className="scroll-mt-20">
            <PeopleSettings />
          </div>

          <div id="limits" className="scroll-mt-20">
            <ConfigForm
              section="limits"
              submitLabel="Save limits"
              title="AI spending limits"
              description="Caps on estimated Claude spend per day. Saved separately from the rest of this page, and applied immediately."
              hint="Saved separately. Applies immediately."
            />
          </div>

          <UpdatesSettings id="updates" />

          <SettingsCard
            id="manual"
            title="Manual of Me"
            description="What Steward knows about you: routines, preferences, what derails you, how direct to be. It's included in every conversation, so keep it accurate."
            footer={
              <>
                <span>Markdown. Included in every conversation.</span>
                <span className="tabular">{manual.length.toLocaleString()} characters</span>
              </>
            }
          >
            <Textarea rows={16} aria-label="Manual of Me" className="resize-y font-mono text-[13px] leading-relaxed" value={manual} onChange={(e) => setManual(e.target.value)} />
          </SettingsCard>

          {(dirty || save.isPending || save.error) && (
            <div className="sticky bottom-4 z-20 flex animate-enter flex-wrap items-center justify-between gap-3 rounded-lg border bg-popover px-4 py-2.5 text-popover-foreground shadow-lg">
              <div className="min-w-0 text-[13px]">
                {save.error ? <ErrorNote error={save.error} /> : <span className="font-medium">You have unsaved changes</span>}
              </div>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => {
                    reset();
                    save.reset();
                  }}
                  disabled={save.isPending}>
                  Discard
                </Button>
                <Button variant="primary" size="sm" onClick={() => save.mutate()} loading={save.isPending}>
                  Save changes
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
