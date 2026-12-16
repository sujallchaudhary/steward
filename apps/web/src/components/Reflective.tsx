/**
 * Reflective check-ins (the gated heartbeat): the Settings card (toggle, beats per day, watch list)
 * and the recent-beats list on the Proactive inbox.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Eye, HeartPulse, Plus } from "lucide-react";
import { useState } from "react";
import { type Heartbeat, type HeartbeatsResponse, type Settings, type WatchItem, api } from "../lib/api.ts";
import { dayTime } from "../lib/format.ts";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input } from "./ui.tsx";

/** Settings card. The toggle and limit are part of the page's Save; the watch list saves immediately. */
export function ReflectiveSettings({ s, setS }: { s: Settings; setS: (s: Settings) => void }) {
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
    <Card>
      <CardTitle icon={<HeartPulse className="size-4 text-accent" />}>Reflective check-ins</CardTitle>
      <p className="mb-3 text-sm text-stone-500 dark:text-stone-400">
        A few times a day, only when something changed, a fast model looks at what moved and your watch list, and speaks up only if it's worth it. Usually it stays silent. Messages follow your quiet hours and daily limit.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={on} onChange={(e) => setS({ ...s, reflectiveCheckins: e.target.checked })} />
          Reflective check-ins on
        </label>
        <label className="block">
          <span className="text-sm font-medium">Check-ins per day (max)</span>
          <span className="block text-xs text-stone-500 dark:text-stone-400">At least 90 minutes apart; 1-6</span>
          <Input
            className="mt-1.5"
            type="number"
            min={1}
            max={6}
            disabled={!on}
            value={s.maxBeatsPerDay ?? 6}
            onChange={(e) => setS({ ...s, maxBeatsPerDay: Number(e.target.value) })}
            onBlur={() => setS({ ...s, maxBeatsPerDay: Math.min(6, Math.max(1, Math.round(s.maxBeatsPerDay || 6))) })}
          />
        </label>
      </div>

      <h3 className="mb-2 mt-5 flex items-center gap-1.5 text-sm font-medium"><Eye className="size-3.5" /> Watch list</h3>
      <p className="mb-2 text-xs text-stone-500 dark:text-stone-400">
        Standing instructions with no fixed time, like "nudge me if I haven't exercised by 6pm". You can also say it in chat.
      </p>
      {watch.isLoading ? null : watch.data?.length ? (
        <ul className="mb-3 divide-y divide-[var(--hairline)] text-sm">
          {watch.data.map((w) => (
            <li key={w.id} className="flex items-start justify-between gap-2 py-2">
              <span>
                {w.text}
                {w.quote && <span className="block text-xs text-stone-500 dark:text-stone-400">you said: "{w.quote.slice(0, 120)}"</span>}
              </span>
              <Button type="button" size="sm" variant="ghost" onClick={() => archive.mutate(w.id)} loading={archive.isPending && archive.variables === w.id} aria-label="Archive">
                <Archive className="size-3.5" /> Archive
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mb-3 text-sm text-stone-500 dark:text-stone-400">Nothing on the watch list.</p>
      )}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim().length >= 3) add.mutate();
        }}
      >
        <Input value={text} maxLength={300} placeholder="Keep an eye on…" onChange={(e) => setText(e.target.value)} />
        <Button type="submit" size="sm" loading={add.isPending} disabled={text.trim().length < 3}>
          <Plus className="size-3.5" /> Add
        </Button>
      </form>
      <ErrorNote error={watch.error ?? add.error ?? archive.error} />
    </Card>
  );
}

const OUTCOME_TONE = { finding: "accent", silent: "neutral", skipped: "warn", error: "bad" } as const;
const outcomeLabel = (b: Heartbeat) => (b.outcome === null ? "running" : b.outcome);
const cost = (n: number) => (n === 0 ? "$0" : n < 0.001 ? "<$0.001" : `$${n.toFixed(3)}`);

/** Recent beats for the Proactive inbox: outcome, time, cost. */
export function RecentBeats({ tz }: { tz: string }) {
  const { data, error } = useQuery({ queryKey: ["heartbeats"], queryFn: () => api.get<HeartbeatsResponse>("/api/heartbeats"), refetchInterval: 60_000 });
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  return (
    <Card className="p-4">
      <CardTitle icon={<HeartPulse className="size-4 text-accent" />} action={<span className="text-xs text-stone-500">{data.enabled ? `${data.today} of ${data.maxPerDay} today` : "off in Settings"}</span>}>
        Reflective check-ins
      </CardTitle>
      {data.beats.length === 0 ? (
        <Empty>No check-ins yet. They run only when something changed, at most {data.maxPerDay} a day.</Empty>
      ) : (
        <table className="w-full text-sm">
          <thead className="sr-only">
            <tr><th>When</th><th>Outcome</th><th>Note</th><th>Cost</th></tr>
          </thead>
          <tbody className="divide-y divide-[var(--hairline)]">
            {data.beats.slice(0, 8).map((b) => (
              <tr key={b.id}>
                <td className="whitespace-nowrap py-1.5 pr-3 text-xs text-stone-500 tabular-nums">{dayTime(b.startedAt, tz)}</td>
                <td className="py-1.5 pr-3"><Badge tone={b.outcome ? OUTCOME_TONE[b.outcome] : "info"}>{outcomeLabel(b)}</Badge></td>
                <td className="py-1.5 pr-3 text-xs text-stone-600 dark:text-stone-300">{b.summary ?? ""}</td>
                <td className="whitespace-nowrap py-1.5 text-right text-xs tabular-nums text-stone-500">{cost(b.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
