import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, CheckCircle2, Circle, Clock, Coffee, GraduationCap, Hourglass, Pin, PinOff, Play, Shuffle, Sunrise, Sunset, Target, Zap } from "lucide-react";
import { Chat } from "../components/Chat.tsx";
import { DayStrip, KindLegend } from "../components/DayStrip.tsx";
import { PendingApprovals } from "../components/Approvals.tsx";
import { RiskBadge, ThisWeek, useRisks } from "../components/Week.tsx";
import { Link } from "../lib/router.tsx";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Spinner, cn } from "../components/ui.tsx";
import { type Overview, type RhythmSource, type Schedule, type Task, api } from "../lib/api.ts";
import { dayTime, hhmm, longDate, time, usd } from "../lib/format.ts";

function useOverview() {
  return useQuery({ queryKey: ["overview"], queryFn: () => api.get<Overview>("/api/overview"), refetchInterval: 60_000 });
}

const KIND_STYLE: Record<string, string> = {
  priority: "border-l-accent bg-accent-soft/50 dark:bg-amber-950/30",
  due: "border-l-red-400 bg-red-50/70 dark:bg-red-950/30",
  learning: "border-l-violet-400 bg-violet-50/70 dark:bg-violet-950/30",
  task: "border-l-stone-300 bg-stone-50 dark:bg-stone-900",
  habit: "border-l-emerald-400 bg-emerald-50/60 dark:bg-emerald-950/30",
  lunch: "border-l-stone-200 bg-transparent dark:border-l-stone-700",
  free: "border-l-stone-400 border border-dashed border-stone-300 bg-transparent dark:border-stone-700",
};
const KIND_LABEL: Record<string, string> = { priority: "Priority", due: "Due today", learning: "Learning", task: "Task", habit: "Habit", lunch: "Break", free: "Kept free" };
const ENERGY_DOT: Record<string, string> = { high: "bg-accent", medium: "bg-stone-400", low: "bg-stone-300 dark:bg-stone-600" };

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
  type Row = { start: number; end: number; node: React.ReactNode; key: string };
  const rows: Row[] = [
    ...o.day.events.map((e) => ({
      key: e.id,
      start: e.allDay ? -1 : minute(e.start),
      end: e.allDay ? -1 : minute(e.end),
      node: (
        <div className={cn("flex items-start gap-3 rounded-xl px-3 py-2.5", e.busy ? "bg-sky-50 dark:bg-sky-950/40" : "bg-stone-50 dark:bg-stone-900")}>
          <span className="w-24 shrink-0 text-xs tabular-nums text-stone-500 dark:text-stone-400">
            {e.allDay ? "All day" : `${time(e.start, tz)}–${time(e.end, tz)}`}
          </span>
          <span className="text-sm">{e.summary ?? "(busy)"}</span>
          <Badge className="ml-auto">{e.busy ? "calendar" : "free"}</Badge>
        </div>
      ),
    })),
    ...(schedule
      ? schedule.blocks.map((b) => {
          const past = b.end <= o.day.minuteNow;
          const finished = done.has(b.title.toLowerCase());
          return {
            key: `s-${b.start}-${b.title}`,
            start: b.start,
            end: b.end,
            node: (
              <div title={b.why} className={cn("flex items-center gap-3 rounded-xl border-l-[3px] px-3 py-2.5", KIND_STYLE[b.kind], (past || finished) && "opacity-55")}>
                <span className="w-24 shrink-0 text-xs tabular-nums text-stone-500 dark:text-stone-400">
                  {hhmm(b.start)}–{hhmm(b.end)}
                </span>
                <span className={cn("min-w-0 flex-1 text-sm", (b.kind === "lunch" || b.kind === "free") && "text-stone-500", finished && "line-through")}>
                  {b.pinned && <Pin className="mr-1.5 inline size-3.5 -translate-y-px text-stone-500" aria-label="Pinned" />}
                  {b.title}
                  {b.part && <span className="ml-1.5 text-xs text-stone-500">part {b.part}</span>}
                  {b.why && <span className="mt-0.5 block truncate text-[11px] text-stone-500 dark:text-stone-400">{b.why}</span>}
                </span>
                {b.kind !== "lunch" && (
                  <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-stone-500" title={b.kind === "free" ? "Protected free time" : `${b.energy} energy work`}>
                    {b.kind !== "free" && <span className={cn("size-1.5 rounded-full", ENERGY_DOT[b.energy])} />}
                    {KIND_LABEL[b.kind]}
                  </span>
                )}
                {b.pinned && b.pinId && (
                  <button
                    type="button"
                    onClick={() => unpin.mutate(b.pinId!)}
                    disabled={unpin.isPending}
                    title="Unpin: let this move when the day is reshuffled"
                    aria-label={`Unpin ${b.title}`}
                    className="shrink-0 rounded-md p-1 text-stone-400 hover:bg-stone-100 hover:text-stone-700 disabled:opacity-50 dark:hover:bg-stone-800 dark:hover:text-stone-200"
                  >
                    <PinOff className="size-3.5" />
                  </button>
                )}
              </div>
            ),
          };
        })
      : o.day.gaps.map((g) => ({
          key: `gap-${g.start}`,
          start: g.start,
          end: g.end,
          node: (
            <div className="flex items-center gap-3 rounded-xl border border-dashed border-stone-300 px-3 py-2 dark:border-stone-700">
              <span className="w-24 shrink-0 text-xs tabular-nums text-stone-500">
                {hhmm(g.start)}–{hhmm(g.end)}
              </span>
              <span className="text-sm text-stone-500 dark:text-stone-400">Free · {Math.round((g.end - g.start) / 5) * 5} min</span>
            </div>
          ),
        }))),
  ].sort((a, b) => a.start - b.start);

  const nowIndex = rows.findIndex((r) => r.start > o.day.minuteNow);
  const nowLine = (
    <div key="now" className="flex items-center gap-2 py-1 text-[11px] font-medium text-accent">
      <span className="size-2 rounded-full bg-accent" /> Now · {hhmm(o.day.minuteNow)}
      <span className="h-px flex-1 bg-accent/40" />
    </div>
  );
  return (
    <>
      {rows.length === 0 ? (
        <Empty>{schedule ? "Nothing left to schedule today." : "Nothing scheduled and no free time left today."}</Empty>
      ) : (
        <div className="space-y-1.5">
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
      {schedule?.warnings && schedule.warnings.length > 0 && (
        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-[12.5px] text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          {schedule.warnings.join(" · ")}
        </p>
      )}
      {schedule && schedule.unscheduled.length > 0 && (
        <p className="mt-3 rounded-lg bg-stone-50 px-3 py-2 text-[12.5px] text-stone-600 dark:bg-stone-900 dark:text-stone-400">
          Doesn't fit today: {schedule.unscheduled.map((u) => u.title).join(" · ")}
        </p>
      )}
      {schedule?.skipped && schedule.skipped.length > 0 && (
        <p className="mt-2 text-[12px] text-stone-500" title={schedule.skipped.map((x) => `${x.title}: ${x.reason}`).join("\n")}>
          Habits skipped today (no room): {schedule.skipped.map((x) => x.title).join(" · ")}
        </p>
      )}
      {schedule && (
        <p className="mt-3 text-[11.5px] text-stone-500">
          {scheduleMeta(schedule)}{" "}
          Best focus hours {schedule.energy.bestHours}
          {schedule.energy.source === "default" ? " (assumed until there's tracking data)" : " (from your tracked activity)"}.
        </p>
      )}
      {!schedule && o.day.plan && <p className="mt-3 text-[11.5px] text-stone-500">Press Reshuffle to turn today's plan into a timetable.</p>}
    </>
  );
}

function greeting(minute: number) {
  if (minute < 5 * 60) return "Still up";
  if (minute < 12 * 60) return "Good morning";
  if (minute < 17 * 60) return "Good afternoon";
  return "Good evening";
}

/** The opening of the day: where things stand, in one calm sentence. */
function Briefing({ o, children }: { o: Overview; children: React.ReactNode }) {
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
  const freeLabel = free >= 60 ? `${+(free / 60).toFixed(1)}h free` : free >= 15 ? `${free} min free` : null;
  const parts = [
    priorities.length ? `${done} of ${priorities.length} priorities done` : "No plan yet",
    next ? `next: ${next.summary ?? "busy"} at ${time(next.start, tz)}` : "nothing else on the calendar",
    freeLabel,
  ].filter(Boolean);
  const spendShare = o.spend.budget > 0 ? Math.min(1, o.spend.today / o.spend.budget) : 0;

  return (
    <section className="relative mb-6 overflow-hidden rounded-[var(--radius-card)] bg-ink px-6 py-7 text-white shadow-[var(--shadow-card)] md:px-8 md:py-8 dark:bg-[#1a2238] dark:ring-1 dark:ring-white/5">
      <div aria-hidden className="pointer-events-none absolute -right-24 -top-28 size-80 rounded-full bg-[radial-gradient(closest-side,rgba(208,158,69,0.28),transparent)]" />
      <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-[#D09E45]/40 to-transparent" />
      <div className="relative flex flex-wrap items-end justify-between gap-6">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#D09E45]">{greeting(o.day.minuteNow)}</p>
          <h1 className="mt-2 font-display text-[34px] font-medium leading-[1.1] md:text-[40px]">{longDate(o.day.date)}</h1>
          <p className="mt-3 max-w-xl text-[14px] leading-relaxed text-white/75">{parts.join(" · ")}</p>
          <div className="mt-4 flex flex-wrap items-center gap-2 text-[12px] text-white/70">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 ring-1 ring-inset ring-white/10">
              <span className={cn("size-1.5 rounded-full", o.day.mode ? "bg-[#D09E45]" : "bg-emerald-400")} />
              {o.day.mode ? `${o.day.mode.kind}${o.day.mode.until ? ` until ${time(o.day.mode.until, tz)}` : ""}` : "Available"}
            </span>
            <span className="inline-flex items-center gap-2 rounded-full bg-white/10 px-2.5 py-1 ring-1 ring-inset ring-white/10" title="Estimated AI spend today vs. daily cap">
              AI {usd(o.spend.today)} / {usd(o.spend.budget)}
              <span className="h-1 w-12 overflow-hidden rounded-full bg-white/15">
                <span className="block h-full rounded-full bg-[#D09E45]" style={{ width: `${Math.max(4, spendShare * 100)}%` }} />
              </span>
            </span>
            {!o.profile.onboarded && (
              <span className="rounded-full bg-[#D09E45]/20 px-2.5 py-1 text-[#F3D9A6] ring-1 ring-inset ring-[#D09E45]/30">Onboarding not finished: say hi to Steward</span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {children}
        </div>
      </div>
    </section>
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
    <li className="flex items-start gap-2.5 py-1.5">
      <button onClick={() => done.mutate()} className="mt-0.5 text-stone-400 hover:text-emerald-600" aria-label={`Complete ${t.title}`}>
        {done.isPending ? <CheckCircle2 className="size-4 text-emerald-600" /> : <Circle className="size-4" />}
      </button>
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 text-sm">{t.title}<RiskBadge risk={risk} /></p>
        <p className="text-xs text-stone-500 dark:text-stone-400">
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
    <div className="mb-5 flex flex-wrap items-center gap-3 rounded-[14px] bg-accent-soft px-4 py-3 text-sm text-amber-900 ring-1 ring-inset ring-amber-200/80 dark:bg-amber-950/40 dark:text-amber-200 dark:ring-amber-900">
      <span className="flex-1">Steward is using UTC. Your browser says you're in {browser.replace(/_/g, " ")}.</span>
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
      <Briefing o={o}>
        <Button size="sm" variant="brass" onClick={() => ritual.mutate("morning")} loading={ritual.isPending && ritual.variables === "morning"}>
          <Sunrise className="size-3.5" /> Morning brief
        </Button>
        <Button size="sm" variant="glass" onClick={() => ritual.mutate("evening")} loading={ritual.isPending && ritual.variables === "evening"}>
          <Sunset className="size-3.5" /> Check-out
        </Button>
        <Button size="sm" variant="glass" onClick={() => block.mutate()} loading={block.isPending} title="Propose calendar focus blocks for today's priorities (you approve first)">
          <CalendarDays className="size-3.5" /> Block time
        </Button>
      </Briefing>
      {ritual.data && <p className="-mt-3 mb-4 text-xs text-stone-500">Ritual: {ritual.data.result} (see Telegram)</p>}
      {block.error && <div className="-mt-3 mb-4"><ErrorNote error={block.error} /></div>}
      <div className="mb-5"><PendingApprovals /></div>

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">
          <Card>
            <CardTitle icon={<Target className="size-4 text-accent" />} action={o.day.plan && <Badge>v{o.day.plan.version}</Badge>}>
              Today's plan
            </CardTitle>
            {o.day.plan?.priorities.length ? (
              <ol className="space-y-2">
                {o.day.plan.priorities.map((p, i) => {
                  const done = doneTitles.has(p.title);
                  return (
                    <li key={i} className="flex items-start gap-3">
                      <span
                        className={cn(
                          "mt-0.5 grid size-6 shrink-0 place-items-center rounded-full font-display text-[13px] font-semibold tabular-nums",
                          done ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300" : "bg-accent-soft text-amber-900 dark:bg-amber-950 dark:text-amber-200",
                        )}
                      >
                        {done ? "✓" : i + 1}
                      </span>
                      <div>
                        <p className={cn("text-sm font-medium", done && "text-stone-400 line-through")}>{p.title}</p>
                        {p.why && <p className="text-xs text-stone-500 dark:text-stone-400">{p.why}</p>}
                      </div>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <Empty>No plan yet. Run the morning brief, or tell Steward what matters today.</Empty>
            )}
          </Card>

          <Card>
            <CardTitle
              icon={<CalendarDays className="size-4 text-sky-600" />}
              action={
                o.day.plan && (
                  <Button size="sm" variant="ghost" onClick={() => reshuffle.mutate()} loading={reshuffle.isPending} title="Rebuild the rest of today's timetable from now">
                    <Shuffle className="size-3.5" /> Reshuffle
                  </Button>
                )
              }
            >
              Your day
            </CardTitle>
            <Agenda o={o} />
            {reshuffle.error && <ErrorNote error={reshuffle.error} />}
          </Card>

          <ThisWeek tz={tz} />

          {o.day.activity.trackedMinutes > 0 && (
            <Card>
              <CardTitle
                icon={<Clock className="size-4 text-sky-600" />}
                action={<Link href="/time" className="text-xs text-stone-500 underline-offset-2 hover:underline">Details</Link>}
              >
                What actually happened · {Math.round(o.day.activity.coverage * 100)}% tracked
              </CardTitle>
              <DayStrip s={o.day.activity} nowMinute={o.day.minuteNow} />
              <KindLegend />
            </Card>
          )}

          <div className="grid gap-5 md:grid-cols-2">
            <Card>
              <CardTitle icon={<Clock className="size-4 text-red-500" />}>Due & overdue</CardTitle>
              {o.day.dueNow.length ? (
                <ul>{o.day.dueNow.map((t) => <TaskLine key={t.id} t={t} tz={tz} />)}</ul>
              ) : (
                <Empty>Nothing due today.</Empty>
              )}
            </Card>
            <Card>
              <CardTitle icon={<Hourglass className="size-4 text-violet-500" />}>Waiting on others</CardTitle>
              {o.day.waitingOn.length ? (
                <ul>{o.day.waitingOn.map((t) => <TaskLine key={t.id} t={t} tz={tz} />)}</ul>
              ) : (
                <Empty>Nothing pending from others.</Empty>
              )}
            </Card>
          </div>
        </div>

        <div className="space-y-5">
          <Card>
            <CardTitle icon={<Zap className="size-4 text-accent" />}>Got 30 minutes?</CardTitle>
            <ul className="space-y-2">
              {o.free.map((f, i) => (
                <li key={i} className="flex items-center gap-3 rounded-xl bg-stone-50 px-3 py-2.5 dark:bg-stone-900">
                  {f.kind === "rest" ? (
                    <Coffee className="size-4 text-sky-600" />
                  ) : f.kind === "goal" ? (
                    <Target className="size-4 text-accent" />
                  ) : f.kind === "learn" ? (
                    <GraduationCap className="size-4 text-violet-500" />
                  ) : (
                    <Play className="size-4 text-emerald-600" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {f.kind === "task" ? f.task.title : f.kind === "goal" ? f.goal.title : f.kind === "learn" ? f.item.title : "Intentional rest"}
                    </p>
                    <p className="text-xs text-stone-500 dark:text-stone-400">
                      {f.minutes} min · {f.reason}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-xs text-stone-500">In Telegram: /free 45 low</p>
          </Card>

          <Chat className="h-[28rem]" />

          <Card>
            <CardTitle icon={<CheckCircle2 className="size-4 text-emerald-600" />}>Done today · {o.day.completedToday.length}</CardTitle>
            {o.day.completedToday.length ? (
              <ul className="space-y-1 text-sm">
                {o.day.completedToday.map((c, i) => (
                  <li key={i} className="flex justify-between gap-2">
                    <span>{c.title}</span>
                    <span className="text-xs tabular-nums text-stone-400">{time(c.completedAt, tz)}</span>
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
