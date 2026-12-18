import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, CalendarDays, Check, Circle, Coffee, GraduationCap, MoreHorizontal, Pin, PinOff, Play, Shuffle, Sunrise, Sunset, Target } from "lucide-react";
import { Button as UIButton } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Progress } from "@/components/ui/progress";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Chat } from "../components/Chat.tsx";
import { DayStrip, KindLegend } from "../components/DayStrip.tsx";
import { PendingApprovals } from "../components/Approvals.tsx";
import { RiskBadge, ThisWeek, useRisks } from "../components/Week.tsx";
import { Link } from "../lib/router.tsx";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Spinner, StatusDot, cn } from "../components/ui.tsx";
import { type Overview, type RhythmSource, type Schedule, type Task, api } from "../lib/api.ts";
import { dayTime, hhmm, longDate, time, usd } from "../lib/format.ts";

function useOverview() {
  return useQuery({ queryKey: ["overview"], queryFn: () => api.get<Overview>("/api/overview"), refetchInterval: 60_000 });
}

/** Thin left rail per kind of block; rows stay neutral. */
const KIND_RAIL: Record<string, string> = {
  priority: "bg-brand",
  due: "bg-danger",
  learning: "bg-info",
  task: "bg-muted-foreground/40",
  habit: "bg-success",
  lunch: "bg-border",
  free: "bg-border",
  calendar: "bg-foreground/60",
};
const KIND_LABEL: Record<string, string> = { priority: "Priority", due: "Due today", learning: "Learning", task: "Task", habit: "Habit", lunch: "Break", free: "Kept free" };
const ENERGY_LABEL: Record<string, string> = { high: "High energy", medium: "Medium energy", low: "Low energy" };

/** "writing takes you 1.6× longer than you estimate" (mirrors paceLine in core). */
const paceText = (b: { label: string; multiplier: number }) =>
  b.multiplier >= 1.05 ? `${b.label} takes you ${b.multiplier}× longer than you estimate` : b.multiplier <= 0.95 ? `${b.label} takes you only ${b.multiplier}× your estimate` : `${b.label} goes about as you estimate`;
const SOURCE_TEXT: Record<RhythmSource, string> = { override: "your setting", calendar: "from your calendar", activity: "learned", default: "assumed" };

function scheduleMeta(s: Schedule): string {
  const byType = (s.pace.byType ?? []).slice(0, 2).map(paceText);
  const pace = s.pace.samples >= 3 ? `Planned at your pace: things take ${s.pace.multiplier}× your estimates${byType.length ? `; ${byType.join("; ")}` : ""}.` : "Planned with your estimates; Steward learns your real pace from focus sessions.";
  const r = s.rhythm;
  const rhythm = r ? ` ${r.lunch ? `Lunch ~${hhmm(r.lunch.start)} (${SOURCE_TEXT[r.lunch.source]})` : "Lunch is on your calendar"}, work ends ~${hhmm(r.workEnd.minute)} (${SOURCE_TEXT[r.workEnd.source]}).` : "";
  return pace + rhythm;
}

/** One timeline row: time column, kind rail, title + why, meta on the right. */
function Row({ start, end, rail, dim, children, meta, title }: { start: string; end?: string; rail: string; dim?: boolean; children: React.ReactNode; meta?: React.ReactNode; title?: string }) {
  return (
    <div title={title} className={cn("group flex items-stretch gap-3 px-2 py-2 transition-colors hover:bg-muted/50", dim && "opacity-50")}>
      <span className="tabular w-[92px] shrink-0 pt-px font-mono text-xs text-muted-foreground">
        {start}
        {end && <span className="text-muted-foreground/60">–{end}</span>}
      </span>
      <span className={cn("w-0.5 shrink-0 rounded-full", rail)} aria-hidden />
      <div className="min-w-0 flex-1">{children}</div>
      {meta && <div className="flex shrink-0 items-start gap-2 pt-px">{meta}</div>}
    </div>
  );
}

function Agenda({ o }: { o: Overview }) {
  const qc = useQueryClient();
  const unpin = useMutation({
    mutationFn: (pinId: string) => api.post(`/api/schedule/pins/${encodeURIComponent(pinId)}/unpin`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["overview"] }),
  });
  const tz = o.profile.timezone;
  const schedule = o.day.plan?.schedule ?? null;
  const done = new Set(o.day.completedToday.map((c) => c.title.toLowerCase()));
  const minute = (iso: string) => {
    const [h, m] = time(iso, tz).split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  type R = { start: number; node: React.ReactNode; key: string };
  const rows: R[] = [
    ...o.day.events.map((e) => ({
      key: e.id,
      start: e.allDay ? -1 : minute(e.start),
      node: (
        <Row start={e.allDay ? "All day" : time(e.start, tz)} end={e.allDay ? undefined : time(e.end, tz)} rail={KIND_RAIL.calendar!} dim={!e.allDay && minute(e.end) <= o.day.minuteNow}>
          <p className="truncate text-sm font-medium">{e.summary ?? "Busy"}</p>
          <p className="text-xs text-muted-foreground">{e.busy ? "Calendar" : "Calendar · free"}</p>
        </Row>
      ),
    })),
    ...(schedule
      ? schedule.blocks.map((b) => {
          const finished = done.has(b.title.toLowerCase());
          const quiet = b.kind === "lunch" || b.kind === "free";
          return {
            key: `s-${b.start}-${b.title}`,
            start: b.start,
            node: (
              <Row
                start={hhmm(b.start)}
                end={hhmm(b.end)}
                rail={KIND_RAIL[b.kind] ?? "bg-border"}
                dim={b.end <= o.day.minuteNow || finished}
                title={b.why}
                meta={
                  <>
                    {!quiet && <span className="hidden text-xs text-muted-foreground sm:inline">{KIND_LABEL[b.kind]}</span>}
                    {b.pinned && b.pinId && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <UIButton
                            variant="ghost"
                            size="icon-xs"
                            onClick={() => unpin.mutate(b.pinId!)}
                            disabled={unpin.isPending}
                            aria-label={`Unpin ${b.title}`}
                            className="text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                          >
                            <PinOff />
                          </UIButton>
                        </TooltipTrigger>
                        <TooltipContent>Unpin: let this move when the day is reshuffled</TooltipContent>
                      </Tooltip>
                    )}
                  </>
                }
              >
                <p className={cn("flex items-center gap-1.5 truncate text-sm", quiet ? "text-muted-foreground" : "font-medium", finished && "line-through")}>
                  {b.pinned && <Pin className="size-3 shrink-0 text-muted-foreground" aria-label="Pinned" />}
                  <span className="truncate">{b.title}</span>
                  {b.part && <span className="shrink-0 text-xs font-normal text-muted-foreground">part {b.part}</span>}
                </p>
                {(b.why || (!quiet && b.energy)) && <p className="truncate text-xs text-muted-foreground">{b.why ?? ENERGY_LABEL[b.energy]}</p>}
              </Row>
            ),
          };
        })
      : o.day.gaps.map((g) => ({
          key: `gap-${g.start}`,
          start: g.start,
          node: (
            <Row start={hhmm(g.start)} end={hhmm(g.end)} rail="bg-border">
              <p className="text-sm text-muted-foreground">Free · {Math.round((g.end - g.start) / 5) * 5} min</p>
            </Row>
          ),
        }))),
  ].sort((a, b) => a.start - b.start);

  const nowIndex = rows.findIndex((r) => r.start > o.day.minuteNow);
  const nowLine = (
    <div key="now" className="flex items-center gap-3 px-2 py-1" aria-label={`Now, ${hhmm(o.day.minuteNow)}`}>
      <span className="tabular w-[92px] shrink-0 font-mono text-xs font-medium text-brand">{hhmm(o.day.minuteNow)}</span>
      <span className="relative h-px flex-1 bg-brand/60">
        <span className="absolute -left-1 -top-[3px] size-[7px] rounded-full bg-brand" />
      </span>
    </div>
  );
  const notes = schedule ? (schedule.warnings?.length ?? 0) + schedule.unscheduled.length + (schedule.skipped?.length ?? 0) : 0;
  return (
    <>
      {rows.length === 0 ? (
        <Empty icon={<CalendarDays />}>{schedule ? "Nothing left to schedule today." : "Nothing scheduled and no free time left today."}</Empty>
      ) : (
        <div className="-mx-2 divide-y divide-border/60">
          {rows.map((r, i) => (
            <div key={r.key}>
              {i === nowIndex && nowLine}
              {r.node}
            </div>
          ))}
          {nowIndex === -1 && nowLine}
        </div>
      )}
      {unpin.error && <ErrorNote error={unpin.error} />}
      {schedule && notes > 0 && (
        <div className="mt-4 space-y-1.5 rounded-md border bg-muted/40 px-3 py-2.5 text-[13px]">
          {schedule.warnings && schedule.warnings.length > 0 && <p>{schedule.warnings.join(" · ")}</p>}
          {schedule.unscheduled.length > 0 && (
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground">Doesn't fit today:</span> {schedule.unscheduled.map((u) => u.title).join(" · ")}
            </p>
          )}
          {schedule.skipped && schedule.skipped.length > 0 && (
            <p className="text-muted-foreground" title={schedule.skipped.map((x) => `${x.title}: ${x.reason}`).join("\n")}>
              <span className="font-medium text-foreground">Habits skipped (no room):</span> {schedule.skipped.map((x) => x.title).join(" · ")}
            </p>
          )}
        </div>
      )}
      {schedule && (
        <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
          {scheduleMeta(schedule)} Best focus hours {schedule.energy.bestHours}
          {schedule.energy.source === "default" ? " (assumed until there's tracking data)" : " (from your tracked activity)"}.
        </p>
      )}
      {!schedule && o.day.plan && <p className="mt-3 text-xs text-muted-foreground">Press Reshuffle to turn today's plan into a timetable.</p>}
    </>
  );
}

function greeting(minute: number) {
  if (minute < 5 * 60) return "Still up";
  if (minute < 12 * 60) return "Good morning";
  if (minute < 17 * 60) return "Good afternoon";
  return "Good evening";
}

/** Where the day stands: four figures in one bordered strip. */
function Figures({ o }: { o: Overview }) {
  const tz = o.profile.timezone;
  const minute = (iso: string) => {
    const [h, m] = time(iso, tz).split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const doneTitles = new Set(o.day.completedToday.map((c) => c.title));
  const priorities = o.day.plan?.priorities ?? [];
  const done = priorities.filter((p) => doneTitles.has(p.title)).length;
  const next = o.day.events.filter((e) => e.busy && !e.allDay && minute(e.start) > o.day.minuteNow).sort((a, b) => minute(a.start) - minute(b.start))[0];
  const free = Math.round(o.day.gaps.reduce((sum, g) => sum + Math.max(0, g.end - Math.max(g.start, o.day.minuteNow)), 0) / 15) * 15;
  const spendShare = o.spend.budget > 0 ? Math.min(1, o.spend.today / o.spend.budget) : 0;
  const cell = "min-w-0 px-5 py-4";
  return (
    <div className="mb-6 grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border shadow-xs lg:grid-cols-4 [&>*]:bg-card">
      <div className={cell}>
        <p className="text-xs font-medium text-muted-foreground">Priorities</p>
        <p className="tabular mt-1 text-2xl font-semibold tracking-tight">
          {priorities.length ? (
            <>
              {done}
              <span className="text-base font-normal text-muted-foreground"> / {priorities.length}</span>
            </>
          ) : (
            "—"
          )}
        </p>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">{priorities.length ? "done today" : "no plan yet"}</p>
      </div>
      <div className={cell}>
        <p className="text-xs font-medium text-muted-foreground">Free time left</p>
        <p className="tabular mt-1 text-2xl font-semibold tracking-tight">{free >= 60 ? `${+(free / 60).toFixed(1)}h` : `${free}m`}</p>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">{next ? `Next: ${next.summary ?? "busy"} at ${time(next.start, tz)}` : "Nothing else on the calendar"}</p>
      </div>
      <div className={cell}>
        <p className="text-xs font-medium text-muted-foreground">Mode</p>
        <p className="mt-1 text-2xl font-semibold capitalize tracking-tight">{o.day.mode ? o.day.mode.kind : "Available"}</p>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">{o.day.mode?.until ? `until ${time(o.day.mode.until, tz)}` : o.day.mode ? "until you're back" : "Nudges follow your quiet hours"}</p>
      </div>
      <div className={cell}>
        <p className="text-xs font-medium text-muted-foreground">AI spend today</p>
        <p className="tabular mt-1 text-2xl font-semibold tracking-tight">
          {usd(o.spend.today)}
          <span className="text-base font-normal text-muted-foreground"> / {usd(o.spend.budget)}</span>
        </p>
        <Progress value={spendShare * 100} className={cn("mt-2 h-1", spendShare >= 0.9 && "[&>*]:bg-danger")} aria-label="Share of the daily cap used" />
      </div>
    </div>
  );
}

function TaskLine({ t, tz }: { t: Task; tz: string }) {
  const qc = useQueryClient();
  const risk = useRisks().get(t.id);
  const done = useMutation({
    mutationFn: () => api.patch(`/api/tasks/${t.id}`, { status: "done" }),
    onSuccess: () => qc.invalidateQueries(),
  });
  return (
    <li className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
      <button
        onClick={() => done.mutate()}
        className={cn(
          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-muted-foreground/40 text-transparent transition-colors hover:border-success hover:text-success",
          done.isPending && "border-success text-success",
        )}
        aria-label={`Complete ${t.title}`}
      >
        <Check className="size-2.5" strokeWidth={3} />
      </button>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <span className="truncate">{t.title}</span>
          <RiskBadge risk={risk} />
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t.kind === "commitment" ? `Promise${t.person ? ` to ${t.person}` : ""}` : t.kind === "follow_up" ? `Waiting${t.person ? ` on ${t.person}` : ""}` : "Task"}
          {t.dueAt && ` · due ${dayTime(t.dueAt, tz)}`}
          {t.recurrence && ` · repeats ${t.recurrence}`}
        </p>
      </div>
    </li>
  );
}

/** A fresh install starts in UTC: offer the browser's time zone once, so days, rituals and quiet hours line up. */
function TimezoneHint({ current }: { current: string }) {
  const qc = useQueryClient();
  // The server stores the current IANA name (browsers may report old aliases like Asia/Calcutta).
  const reported = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const browser = reported === "Asia/Calcutta" ? "Asia/Kolkata" : reported;
  const [dismissed, setDismissed] = useState(() => localStorage.getItem("tz-hint-dismissed") === current);
  const set = useMutation({ mutationFn: () => api.patch("/api/settings", { timezone: browser }), onSuccess: () => qc.invalidateQueries() });
  if (!browser || browser === current || current !== "UTC" || dismissed) return null;
  return (
    <div className="mb-6 flex flex-wrap items-center gap-3 rounded-lg border bg-card px-4 py-3 text-sm shadow-xs">
      <span className="flex-1 text-muted-foreground">
        Steward is using <span className="font-medium text-foreground">UTC</span>. Your browser says you're in {browser.replace(/_/g, " ")}.
      </span>
      <Button size="sm" variant="primary" onClick={() => set.mutate()} loading={set.isPending}>
        Use {browser.split("/").at(-1)?.replace(/_/g, " ")} time
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          localStorage.setItem("tz-hint-dismissed", current);
          setDismissed(true);
        }}
      >
        Keep UTC
      </Button>
    </div>
  );
}

const FREE_ICON = { rest: Coffee, goal: Target, learn: GraduationCap, task: Play } as const;

export function Today() {
  const { data: o, isLoading, error } = useOverview();
  const qc = useQueryClient();
  const reshuffle = useMutation({ mutationFn: () => api.post("/api/schedule/rebuild"), onSuccess: () => qc.invalidateQueries({ queryKey: ["overview"] }) });
  const block = useMutation({ mutationFn: () => api.post("/api/time-blocks/propose"), onSuccess: () => qc.invalidateQueries({ queryKey: ["approvals"] }) });
  const ritual = useMutation({
    mutationFn: (kind: "morning" | "evening") => api.post<{ result: string }>(`/api/rituals/${kind}/run`),
    onSuccess: () => qc.invalidateQueries(),
  });

  if (isLoading) return <Spinner />;
  if (error || !o) return <ErrorNote error={error} />;
  const tz = o.profile.timezone;
  const doneTitles = new Set(o.day.completedToday.map((c) => c.title));

  return (
    <>
      <TimezoneHint current={tz} />

      <div className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">{longDate(o.day.date)}</p>
          <h1 className="mt-1 text-xl font-semibold tracking-tight">{greeting(o.day.minuteNow)}</h1>
          {!o.profile.onboarded && <p className="mt-1 text-sm text-muted-foreground">Onboarding isn't finished yet. Say hi to Steward in the chat to set things up.</p>}
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => ritual.mutate("morning")} loading={ritual.isPending && ritual.variables === "morning"}>
            <Sunrise /> Morning brief
          </Button>
          <Button size="sm" variant="secondary" onClick={() => ritual.mutate("evening")} loading={ritual.isPending && ritual.variables === "evening"}>
            <Sunset /> Check-out
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <UIButton variant="outline" size="icon-sm" aria-label="More actions">
                <MoreHorizontal />
              </UIButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuItem onSelect={() => block.mutate()} disabled={block.isPending} className="items-start">
                <CalendarDays className="mt-0.5" />
                <div>
                  <p>Block time on calendar</p>
                  <p className="text-xs text-muted-foreground">Proposes focus blocks; you approve first</p>
                </div>
              </DropdownMenuItem>
              {o.day.plan && (
                <DropdownMenuItem onSelect={() => reshuffle.mutate()} disabled={reshuffle.isPending} className="items-start">
                  <Shuffle className="mt-0.5" />
                  <div>
                    <p>Reshuffle the rest of today</p>
                    <p className="text-xs text-muted-foreground">Rebuilds the timetable from now</p>
                  </div>
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {ritual.data && <p className="-mt-3 mb-4 text-xs text-muted-foreground">Ritual: {ritual.data.result}. It was sent to your chat.</p>}
      {block.error && (
        <div className="-mt-3 mb-4">
          <ErrorNote error={block.error} />
        </div>
      )}

      <Figures o={o} />
      <div className="mb-6 empty:hidden">
        <PendingApprovals />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <Card>
            <CardTitle action={o.day.plan && <Badge>Version {o.day.plan.version}</Badge>}>Today's priorities</CardTitle>
            {o.day.plan?.priorities.length ? (
              <ol className="divide-y divide-border/60">
                {o.day.plan.priorities.map((p, i) => {
                  const done = doneTitles.has(p.title);
                  return (
                    <li key={i} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
                      <span
                        className={cn(
                          "tabular mt-px flex size-5 shrink-0 items-center justify-center rounded-md border text-[11px] font-semibold",
                          done ? "border-success/30 bg-success/10 text-success" : "bg-muted text-muted-foreground",
                        )}
                      >
                        {done ? <Check className="size-3" /> : i + 1}
                      </span>
                      <div className="min-w-0">
                        <p className={cn("text-sm font-medium", done && "text-muted-foreground line-through")}>{p.title}</p>
                        {p.why && <p className="mt-0.5 text-xs text-muted-foreground">{p.why}</p>}
                      </div>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <Empty icon={<Target />}>No plan yet. Run the morning brief, or tell Steward what matters today.</Empty>
            )}
          </Card>

          <Card>
            <CardTitle
              action={
                o.day.plan && (
                  <Button size="sm" variant="ghost" onClick={() => reshuffle.mutate()} loading={reshuffle.isPending} title="Rebuild the rest of today's timetable from now">
                    <Shuffle /> Reshuffle
                  </Button>
                )
              }
            >
              Schedule
            </CardTitle>
            <Agenda o={o} />
            {reshuffle.error && <ErrorNote error={reshuffle.error} />}
          </Card>

          <ThisWeek tz={tz} />

          {o.day.activity.trackedMinutes > 0 && (
            <Card>
              <CardTitle
                action={
                  <Link href="/time" className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
                    Details <ArrowUpRight className="size-3" />
                  </Link>
                }
              >
                Tracked time <span className="font-normal text-muted-foreground">· {Math.round(o.day.activity.coverage * 100)}% of the day</span>
              </CardTitle>
              <DayStrip s={o.day.activity} nowMinute={o.day.minuteNow} />
              <KindLegend />
            </Card>
          )}

          <div className="grid gap-6 md:grid-cols-2">
            <Card>
              <CardTitle action={o.day.dueNow.length > 0 && <Badge tone="bad">{o.day.dueNow.length}</Badge>}>Due & overdue</CardTitle>
              {o.day.dueNow.length ? <ul className="divide-y divide-border/60">{o.day.dueNow.map((t) => <TaskLine key={t.id} t={t} tz={tz} />)}</ul> : <Empty>Nothing due today.</Empty>}
            </Card>
            <Card>
              <CardTitle action={o.day.waitingOn.length > 0 && <Badge>{o.day.waitingOn.length}</Badge>}>Waiting on others</CardTitle>
              {o.day.waitingOn.length ? <ul className="divide-y divide-border/60">{o.day.waitingOn.map((t) => <TaskLine key={t.id} t={t} tz={tz} />)}</ul> : <Empty>Nothing pending from others.</Empty>}
            </Card>
          </div>
        </div>

        <div className="min-w-0 space-y-6">
          <Chat className="h-[30rem]" />

          <Card>
            <CardTitle description="Three ways to use a short gap">Got 30 minutes?</CardTitle>
            <ul className="-mx-2">
              {o.free.map((f, i) => {
                const Icon = FREE_ICON[f.kind];
                return (
                  <li key={i} className="flex items-start gap-3 rounded-md px-2 py-2 transition-colors hover:bg-muted/50">
                    <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground">
                      <Icon className="size-3.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{f.kind === "task" ? f.task.title : f.kind === "goal" ? f.goal.title : f.kind === "learn" ? f.item.title : "Intentional rest"}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {f.minutes} min · {f.reason}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
            <p className="mt-3 text-xs text-muted-foreground">
              In chat: <code className="rounded border bg-muted px-1 py-px font-mono text-[11px]">/free 45 low</code>
            </p>
          </Card>

          <Card>
            <CardTitle action={<StatusDot tone="good">{o.day.completedToday.length} done</StatusDot>}>Completed today</CardTitle>
            {o.day.completedToday.length ? (
              <ul className="space-y-2 text-sm">
                {o.day.completedToday.map((c, i) => (
                  <li key={i} className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-2">
                      <Circle className="size-1.5 shrink-0 fill-success text-success" />
                      <span className="truncate">{c.title}</span>
                    </span>
                    <span className="tabular shrink-0 font-mono text-xs text-muted-foreground">{time(c.completedAt, tz)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>Nothing yet, and that's fine.</Empty>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
