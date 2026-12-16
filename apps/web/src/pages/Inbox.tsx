import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing, ChevronDown, Clock3, ThumbsDown, ThumbsUp } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, Empty, ErrorNote, PageHeader, Spinner, cn } from "../components/ui.tsx";
import { type Matter, type Overview, api } from "../lib/api.ts";
import { PendingApprovals } from "../components/Approvals.tsx";
import { RecentBeats } from "../components/Reflective.tsx";
import { dayTime, relative } from "../lib/format.ts";

const TYPE_LABEL: Record<string, string> = {
  due_soon: "Coming due",
  follow_up: "Follow-up",
  free_gap: "Free time",
  plan_slipping: "Plan slipping",
  goal_neglected: "Quiet goal",
  heartbeat: "Check-in",
  deadline_risk: "Deadline risk",
};
const STATE_TONE = { offered: "accent", open: "info", snoozed: "neutral", resolved: "good", dismissed: "neutral" } as const;

function MatterCard({ m, tz }: { m: Matter; tz: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(m.state === "offered");
  const respond = useMutation({
    mutationFn: (body: { action: string; minutes?: number }) => api.post(`/api/matters/${m.id}/respond`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["matters"] }),
  });
  const live = m.state === "offered" || m.state === "open" || m.state === "snoozed";
  return (
    <Card className={cn("p-4", !live && "opacity-70")}>
      <button className="flex w-full items-start gap-3 text-left" onClick={() => setOpen(!open)}>
        <BellRing className={cn("mt-0.5 size-4 shrink-0", m.impact === "high" ? "text-red-500" : m.impact === "medium" ? "text-accent" : "text-stone-400")} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{m.summary}</p>
          <p className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-stone-500 dark:text-stone-400">
            <span>{TYPE_LABEL[m.type] ?? m.type}</span>
            <span>{m.impact} impact</span>
            {m.deadline && <span>deadline {dayTime(m.deadline, tz)}</span>}
            {m.state === "open" && m.nextCheck && <span>next look {relative(m.nextCheck)}</span>}
            {m.snoozedUntil && m.state === "snoozed" && <span>snoozed until {dayTime(m.snoozedUntil, tz)}</span>}
          </p>
        </div>
        <Badge tone={STATE_TONE[m.state]}>{m.state === "open" && m.prepared ? "kept private" : m.state}</Badge>
        <ChevronDown className={cn("size-4 text-stone-400 transition", open && "rotate-180")} />
      </button>
      {open && (
        <div className="mt-3 border-t border-stone-100 pt-3 dark:border-stone-800">
          {m.prepared ? (
            <pre className="whitespace-pre-wrap rounded-xl bg-stone-50 p-3 font-sans text-sm dark:bg-stone-900">{m.prepared}</pre>
          ) : (
            <p className="text-sm text-stone-500">No prepared work yet. Steward prepares it when it decides this is worth your attention.</p>
          )}
          {live && (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" variant="primary" onClick={() => respond.mutate({ action: "done" })} loading={respond.isPending}>Handled</Button>
              <Button size="sm" onClick={() => respond.mutate({ action: "snooze", minutes: 180 })}>
                <Clock3 className="size-3.5" /> 3h
              </Button>
              <Button size="sm" onClick={() => respond.mutate({ action: "snooze", minutes: 24 * 60 })}>Tomorrow</Button>
              <Button size="sm" variant="ghost" onClick={() => respond.mutate({ action: "dismiss" })}>Dismiss</Button>
            </div>
          )}
          <div className="mt-3 flex items-center gap-2 text-xs text-stone-500">
            Was this useful?
            <button onClick={() => respond.mutate({ action: "useful" })} className={cn("rounded p-1 hover:bg-stone-100 dark:hover:bg-stone-800", m.feedback === "useful" && "text-emerald-600")}>
              <ThumbsUp className="size-3.5" />
            </button>
            <button onClick={() => respond.mutate({ action: "not_useful" })} className={cn("rounded p-1 hover:bg-stone-100 dark:hover:bg-stone-800", m.feedback === "not_useful" && "text-red-500")}>
              <ThumbsDown className="size-3.5" />
            </button>
          </div>
          <ErrorNote error={respond.error} />
        </div>
      )}
    </Card>
  );
}

export function Inbox() {
  const qc = useQueryClient();
  const tz = qc.getQueryData<Overview>(["overview"])?.profile.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { data, isLoading, error } = useQuery({ queryKey: ["matters"], queryFn: () => api.get<Matter[]>("/api/matters"), refetchInterval: 60_000 });
  const live = data?.filter((m) => ["offered", "open", "snoozed"].includes(m.state)) ?? [];
  const closed = data?.filter((m) => !["offered", "open", "snoozed"].includes(m.state)) ?? [];
  return (
    <>
      <PageHeader
        title="Proactive inbox"
        subtitle="What Steward noticed on its own. It checks every 5 minutes, prepares the work, and only messages you when it's worth the interruption. Your feedback tunes it."
      />
      {isLoading ? (
        <Spinner />
      ) : error ? (
        <ErrorNote error={error} />
      ) : (
        <div className="space-y-3">
          <PendingApprovals showRecent />
          {live.length === 0 && <Card><Empty>Nothing needs you right now.</Empty></Card>}
          {live.map((m) => <MatterCard key={m.id} m={m} tz={tz} />)}
          <RecentBeats tz={tz} />
          {closed.length > 0 && <h2 className="pt-4 text-sm font-semibold text-stone-500">Recently closed</h2>}
          {closed.map((m) => <MatterCard key={m.id} m={m} tz={tz} />)}
        </div>
      )}
    </>
  );
}
