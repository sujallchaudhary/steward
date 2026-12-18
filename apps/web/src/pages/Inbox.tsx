import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Clock3, Inbox as InboxIcon, ThumbsDown, ThumbsUp } from "lucide-react";
import { useState } from "react";
import { Button as UIButton } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge, Button, Empty, ErrorNote, PageHeader, Spinner, StatusDot, type Tone, cn } from "../components/ui.tsx";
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
  keep_in_touch: "Keep in touch",
  meeting_prep: "Meeting brief",
  app_event: "App event",
};
const STATE_TONE = { offered: "accent", open: "info", snoozed: "neutral", resolved: "good", dismissed: "neutral" } as const;
const STATE_LABEL = { offered: "Offered", open: "Open", snoozed: "Snoozed", resolved: "Resolved", dismissed: "Dismissed" } as const;
const IMPACT: Record<Matter["impact"], { tone: Tone; label: string }> = {
  high: { tone: "bad", label: "High" },
  medium: { tone: "warn", label: "Medium" },
  low: { tone: "neutral", label: "Low" },
};
const isLive = (m: Matter) => m.state === "offered" || m.state === "open" || m.state === "snoozed";

/** Column template shared by the header and every row (md and up; rows stack below that). */
const COLS = "md:grid md:grid-cols-[minmax(0,1fr)_120px_84px_132px_104px_16px] md:items-center md:gap-4";

function MatterRow({ m, tz }: { m: Matter; tz: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(m.state === "offered");
  const respond = useMutation({
    mutationFn: (body: { action: string; minutes?: number }) => api.post(`/api/matters/${m.id}/respond`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["matters"] }),
  });
  const live = isLive(m);
  const busy = (action: string, minutes?: number) => respond.isPending && respond.variables?.action === action && respond.variables.minutes === minutes;
  const sub = [
    m.state === "open" && m.nextCheck ? `Next look ${relative(m.nextCheck)}` : null,
    m.snoozedUntil && m.state === "snoozed" ? `Snoozed until ${dayTime(m.snoozedUntil, tz)}` : null,
  ].filter(Boolean);
  const rate = (action: "useful" | "not_useful", Icon: typeof ThumbsUp, label: string) => (
    <Tooltip>
      <TooltipTrigger asChild>
        <UIButton
          variant="ghost"
          size="icon-xs"
          onClick={() => respond.mutate({ action })}
          aria-pressed={m.feedback === action}
          aria-label={label}
          className={cn("text-muted-foreground hover:text-foreground", m.feedback === action && "bg-accent text-foreground")}
        >
          <Icon className="size-3.5" />
        </UIButton>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
  return (
    <li className={cn(open && "bg-muted/30")}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className={cn("flex w-full items-start gap-3 px-4 py-3 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:bg-muted/50", COLS)}
      >
        <div className="min-w-0 flex-1">
          <p className={cn("text-sm font-medium", !live && "text-muted-foreground")}>{m.summary}</p>
          {/* Stacked meta below md; the columns carry it from md up. */}
          <p className="mt-0.5 text-xs text-muted-foreground md:hidden">
            {[TYPE_LABEL[m.type] ?? m.type, `${IMPACT[m.impact].label} impact`, m.deadline ? `Due ${dayTime(m.deadline, tz)}` : null, ...sub].filter(Boolean).join(" · ")}
          </p>
          {sub.length > 0 && <p className="mt-0.5 hidden text-xs text-muted-foreground md:block">{sub.join(" · ")}</p>}
        </div>
        <span className="hidden truncate text-xs text-muted-foreground md:block">{TYPE_LABEL[m.type] ?? m.type}</span>
        <span className="hidden md:block">
          <StatusDot tone={IMPACT[m.impact].tone}>{IMPACT[m.impact].label}</StatusDot>
        </span>
        <span className="tabular hidden truncate font-mono text-xs text-muted-foreground md:block">{m.deadline ? dayTime(m.deadline, tz) : "—"}</span>
        <span className="shrink-0">
          <Badge tone={STATE_TONE[m.state]}>{m.state === "open" && m.prepared ? "Kept private" : STATE_LABEL[m.state]}</Badge>
        </span>
        <ChevronRight className={cn("mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform md:mt-0", open && "rotate-90")} aria-hidden />
      </button>
      {open && (
        <div className="px-4 pb-4">
          <div className="rounded-md border bg-card">
            <div className="flex items-center justify-between gap-3 border-b px-3 py-2">
              <span className="label">Prepared by Steward</span>
              {m.offeredAt && <span className="tabular font-mono text-[11px] text-muted-foreground">Offered {dayTime(m.offeredAt, tz)}</span>}
            </div>
            {m.prepared ? (
              <div className="max-h-80 overflow-y-auto px-3 py-2.5 text-sm leading-relaxed whitespace-pre-wrap">{m.prepared}</div>
            ) : (
              <p className="px-3 py-2.5 text-[13px] text-muted-foreground">No prepared work yet. Steward prepares it when it decides this is worth your attention.</p>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            {live ? (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="primary" onClick={() => respond.mutate({ action: "done" })} loading={busy("done")}>
                  Handled
                </Button>
                <Button size="sm" onClick={() => respond.mutate({ action: "snooze", minutes: 180 })} loading={busy("snooze", 180)}>
                  <Clock3 className="size-3.5" /> Snooze 3h
                </Button>
                <Button size="sm" onClick={() => respond.mutate({ action: "snooze", minutes: 24 * 60 })} loading={busy("snooze", 24 * 60)}>
                  Tomorrow
                </Button>
                <Button size="sm" variant="ghost" onClick={() => respond.mutate({ action: "dismiss" })} loading={busy("dismiss")}>
                  Dismiss
                </Button>
              </div>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span className="mr-1">Was this useful?</span>
              {rate("useful", ThumbsUp, "Useful")}
              {rate("not_useful", ThumbsDown, "Not useful")}
            </div>
          </div>
          {respond.error && (
            <div className="mt-3">
              <ErrorNote error={respond.error} />
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function MatterList({ title, items, tz, empty }: { title: string; items: Matter[]; tz: string; empty?: string }) {
  return (
    <section className="overflow-hidden rounded-lg border bg-card text-card-foreground shadow-xs">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight">
          {title}
          <span className="tabular font-mono text-xs font-normal text-muted-foreground">{items.length}</span>
        </h2>
      </div>
      {items.length === 0 ? (
        <div className="border-t">
          <Empty icon={<InboxIcon />}>{empty}</Empty>
        </div>
      ) : (
        <>
          <div className={cn("hidden border-y bg-muted/40 px-4 py-1.5 text-xs font-medium text-muted-foreground", COLS)}>
            <span>Matter</span>
            <span>Type</span>
            <span>Impact</span>
            <span>Deadline</span>
            <span>State</span>
            <span />
          </div>
          <ul className="divide-y divide-border/60 border-t md:border-t-0">
            {items.map((m) => (
              <MatterRow key={m.id} m={m} tz={tz} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

export function Inbox() {
  const qc = useQueryClient();
  const tz = qc.getQueryData<Overview>(["overview"])?.profile.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { data, isLoading, error } = useQuery({ queryKey: ["matters"], queryFn: () => api.get<Matter[]>("/api/matters"), refetchInterval: 60_000 });
  const live = data?.filter(isLive) ?? [];
  const closed = data?.filter((m) => !isLive(m)) ?? [];
  return (
    <>
      <PageHeader
        eyebrow="Proactive"
        title="Inbox"
        subtitle="What Steward noticed on its own. It checks every 5 minutes, prepares the work, and only messages you when it's worth the interruption. Your feedback tunes it."
        actions={data && <span className="text-xs text-muted-foreground">{live.length} open · {closed.length} closed</span>}
      />
      {isLoading ? (
        <Spinner />
      ) : error ? (
        <ErrorNote error={error} />
      ) : (
        <div className="space-y-6">
          <PendingApprovals showRecent />
          <MatterList title="Needs attention" items={live} tz={tz} empty="Nothing needs you right now." />
          <RecentBeats tz={tz} />
          {closed.length > 0 && <MatterList title="Recently closed" items={closed} tz={tz} />}
        </div>
      )}
    </>
  );
}
