/**
 * Reflective check-ins (the gated heartbeat): the Settings card (toggle, beats per day, watch list)
 * and the recent-beats list on the Proactive inbox.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Eye, HeartPulse, Plus } from "lucide-react";
import { useState } from "react";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { type Heartbeat, type HeartbeatsResponse, type Settings, type WatchItem, api } from "../lib/api.ts";
import { dayTime } from "../lib/format.ts";
import { SettingField, SettingsCard } from "./ConfigForm.tsx";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, cn } from "./ui.tsx";

/** Settings card. The toggle and limit are part of the page's Save; the watch list saves immediately. */
export function ReflectiveSettings({ s, setS, id }: { s: Settings; setS: (s: Settings) => void; id?: string }) {
  const qc = useQueryClient();
  const watch = useQuery({ queryKey: ["watch"], queryFn: () => api.get<WatchItem[]>("/api/watch") });
  const [text, setText] = useState("");
  const add = useMutation({
    mutationFn: () => api.post<WatchItem>("/api/watch", { text }),
    onSuccess: () => {
      setText("");
      void qc.invalidateQueries({ queryKey: ["watch"] });
    },
  });
  const archive = useMutation({
    mutationFn: (id: string) => api.post(`/api/watch/${id}/archive`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["watch"] }),
  });
  const on = s.reflectiveCheckins ?? true;
  return (
    <SettingsCard
      id={id}
      title="Reflective check-ins"
      description="A few times a day, only when something changed, a fast model looks at what moved and your watch list, and speaks up only if it's worth it. Usually it stays silent. Messages follow your quiet hours and daily limit."
      bodyClassName="p-0"
      footer={<span>The watch list saves as you change it. Other changes save with the page.</span>}
    >
      <div className="space-y-5 p-5">
        <div className="flex items-start justify-between gap-6">
          <div className="min-w-0">
            <Label htmlFor="reflective-on" className="text-[13px]">
              Reflective check-ins
            </Label>
            <p className="mt-1.5 text-xs text-muted-foreground">{on ? "On. Steward may check in when something changed." : "Off. Steward won't check in on its own."}</p>
          </div>
          <Switch id="reflective-on" checked={on} onCheckedChange={(v) => setS({ ...s, reflectiveCheckins: v })} />
        </div>
        <SettingField label="Check-ins per day (max)" htmlFor="reflective-max" hint="At least 90 minutes apart; 1-6.">
          <Input
            id="reflective-max"
            className="tabular max-w-32"
            type="number"
            min={1}
            max={6}
            disabled={!on}
            value={s.maxBeatsPerDay ?? 6}
            onChange={(e) => setS({ ...s, maxBeatsPerDay: Number(e.target.value) })}
            onBlur={() => setS({ ...s, maxBeatsPerDay: Math.min(6, Math.max(1, Math.round(s.maxBeatsPerDay || 6))) })}
          />
        </SettingField>
      </div>

      <div className="border-t px-5 py-5">
        <h3 className="flex items-center gap-2 text-[13px] font-medium">
          <Eye className="size-3.5 text-muted-foreground" /> Watch list
          {watch.data && watch.data.length > 0 && <Badge>{watch.data.length}</Badge>}
        </h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          Standing instructions with no fixed time, like "nudge me if I haven't exercised by 6pm". You can also say it in chat.
        </p>
        {watch.isLoading ? null : watch.data?.length ? (
          <ul className="mt-3 divide-y rounded-md border">
            {watch.data.map((w) => (
              <li key={w.id} className="group flex items-start justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0 text-[13px]">
                  <p className="text-foreground">{w.text}</p>
                  {w.quote && <p className="mt-0.5 truncate text-xs text-muted-foreground">You said: "{w.quote.slice(0, 120)}"</p>}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 shrink-0 px-2 text-xs text-muted-foreground"
                  onClick={() => archive.mutate(w.id)}
                  loading={archive.isPending && archive.variables === w.id}
                  aria-label="Archive"
                >
                  <Archive className="size-3.5" /> Archive
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">Nothing on the watch list.</p>
        )}
        <form
          className="mt-3 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim().length >= 3) add.mutate();
          }}
        >
          <Input value={text} maxLength={300} placeholder="Keep an eye on…" aria-label="New watch item" onChange={(e) => setText(e.target.value)} />
          <Button type="submit" loading={add.isPending} disabled={text.trim().length < 3}>
            <Plus className="size-3.5" /> Add
          </Button>
        </form>
        {(watch.error ?? add.error ?? archive.error) ? (
          <div className="mt-3">
            <ErrorNote error={watch.error ?? add.error ?? archive.error} />
          </div>
        ) : null}
      </div>
    </SettingsCard>
  );
}

const OUTCOME_TONE = { finding: "accent", silent: "neutral", skipped: "warn", error: "bad" } as const;
const outcomeLabel = (b: Heartbeat) => (b.outcome === null ? "Running" : b.outcome[0]!.toUpperCase() + b.outcome.slice(1));
const cost = (n: number) => (n === 0 ? "$0" : n < 0.001 ? "<$0.001" : `$${n.toFixed(3)}`);

/** Recent beats for the Proactive inbox: outcome, time, cost. */
export function RecentBeats({ tz }: { tz: string }) {
  const { data, error } = useQuery({ queryKey: ["heartbeats"], queryFn: () => api.get<HeartbeatsResponse>("/api/heartbeats"), refetchInterval: 60_000 });
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  return (
    <Card className="p-0">
      <div className="px-5 pt-5">
        <CardTitle
          icon={<HeartPulse />}
          action={<span className="tabular text-xs text-muted-foreground">{data.enabled ? `${data.today} of ${data.maxPerDay} today` : "Off in Settings"}</span>}
        >
          Reflective check-ins
        </CardTitle>
      </div>
      {data.beats.length === 0 ? (
        <Empty icon={<HeartPulse />}>No check-ins yet. They run only when something changed, at most {data.maxPerDay} a day.</Empty>
      ) : (
        <table className="w-full text-sm">
          <thead className="border-y bg-muted/30 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-5 py-2 font-medium">When</th>
              <th className="py-2 pr-3 font-medium">Outcome</th>
              <th className="py-2 pr-3 font-medium">Note</th>
              <th className="px-5 py-2 text-right font-medium">Cost</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {data.beats.slice(0, 8).map((b) => (
              <tr key={b.id} className="align-top">
                <td className="tabular px-5 py-2.5 text-xs whitespace-nowrap text-muted-foreground">{dayTime(b.startedAt, tz)}</td>
                <td className="py-2.5 pr-3">
                  <Badge tone={b.outcome ? OUTCOME_TONE[b.outcome] : "info"}>{outcomeLabel(b)}</Badge>
                </td>
                <td className={cn("py-2.5 pr-3 text-[13px]", b.outcome === "finding" ? "text-foreground" : "text-muted-foreground")}>{b.summary ?? ""}</td>
                <td className="tabular px-5 py-2.5 text-right text-xs whitespace-nowrap text-muted-foreground">{cost(b.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
