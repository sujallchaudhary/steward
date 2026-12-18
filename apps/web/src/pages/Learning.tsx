import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Bookmark,
  BookOpen,
  Check,
  CircleCheck,
  CircleDot,
  Circle,
  FileText,
  GraduationCap,
  Hammer,
  Headphones,
  Inbox,
  Lightbulb,
  Link2,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  ScrollText,
  Sparkles,
  Target,
  Video,
  X,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import { Button as UIButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, PageHeader, Select, Spinner, Textarea, cn } from "../components/ui.tsx";
import { type LearningItem, type LearningResponse, type Track, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Sources } from "../components/Sources.tsx";
import { ReviewDeck, TrackRetention, useRecall } from "../components/ReviewDeck.tsx";

const TYPE_ICON: Record<LearningItem["type"], LucideIcon> = {
  video: Video,
  article: FileText,
  course: GraduationCap,
  book: BookOpen,
  paper: ScrollText,
  project: Hammer,
  podcast: Headphones,
  other: Bookmark,
};

function useLearning() {
  return useQuery({ queryKey: ["learning"], queryFn: () => api.get<LearningResponse>("/api/learning") });
}
function useItemUpdate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; status?: LearningItem["status"]; trackId?: string | null; takeaway?: string }) => api.patch(`/api/learning/items/${v.id}`, v),
    onSuccess: () => qc.invalidateQueries(),
  });
}

/** A small ghost icon button with a tooltip (row actions). */
function IconAction({ label, onClick, children, className }: { label: string; onClick: () => void; children: React.ReactNode; className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UIButton variant="ghost" size="icon-xs" onClick={onClick} aria-label={label} className={cn("size-7 text-muted-foreground hover:text-foreground", className)}>
          {children}
        </UIButton>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function ItemRow({ item, showTrack, tracks }: { item: LearningItem; showTrack?: boolean; tracks?: Track[] }) {
  const update = useItemUpdate();
  const [finishing, setFinishing] = useState(false);
  const [takeaway, setTakeaway] = useState("");
  const Icon = TYPE_ICON[item.type];
  const meta = [item.siteName, item.estMin && `${item.estMin} min`].filter(Boolean).join(" · ");
  return (
    <li className="group -mx-2 rounded-md px-2 py-2.5 transition-colors hover:bg-muted/50">
      <div className="flex items-start gap-3">
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-label={item.type} />
        <div className="min-w-0 flex-1">
          <p className="flex min-w-0 items-center gap-2 text-sm font-medium">
            {item.url ? (
              <a href={item.url} target="_blank" rel="noreferrer noopener" className="inline-flex min-w-0 items-center gap-1 underline-offset-2 hover:underline">
                <span className="truncate">{item.title}</span>
                <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" />
              </a>
            ) : (
              <span className="truncate">{item.title}</span>
            )}
            {item.status === "in_progress" && <Badge tone="accent">In progress</Badge>}
          </p>
          {(meta || item.note) && (
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              {meta}
              {meta && item.note && " · "}
              {item.note && <span className="italic">“{item.note}”</span>}
            </p>
          )}
          {item.reason && (
            <p className="mt-1 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">Why: </span>
              {item.reason}
            </p>
          )}
        </div>
        {showTrack && tracks && (
          <Select className="h-7 w-36 shrink-0 text-xs" value={item.trackId ?? ""} onChange={(e) => update.mutate({ id: item.id, trackId: e.target.value || null })} aria-label="Track">
            <option value="">No track</option>
            {tracks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
          </Select>
        )}
        <div className="flex shrink-0 items-center gap-0.5">
          {item.status === "suggested" ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => update.mutate({ id: item.id, status: "rejected" })}>
                Dismiss
              </Button>
              <Button size="sm" variant="primary" onClick={() => update.mutate({ id: item.id, status: "queued" })}>
                Accept
              </Button>
            </>
          ) : item.status === "backlog" ? (
            <Button size="sm" className="h-7" onClick={() => update.mutate({ id: item.id, status: "queued" })} disabled={!item.trackId} title={item.trackId ? "" : "Pick a track first"}>
              Queue
            </Button>
          ) : (
            <>
              {item.status === "queued" && (
                <IconAction label="Start" onClick={() => update.mutate({ id: item.id, status: "in_progress" })}>
                  <Play />
                </IconAction>
              )}
              {item.status === "in_progress" && (
                <IconAction label="Pause" onClick={() => update.mutate({ id: item.id, status: "queued" })}>
                  <Pause />
                </IconAction>
              )}
              <IconAction label="Finish" onClick={() => setFinishing(!finishing)} className={cn(finishing && "bg-muted text-foreground")}>
                <Check />
              </IconAction>
            </>
          )}
          {item.status !== "suggested" && (
            <IconAction label="Drop" onClick={() => update.mutate({ id: item.id, status: "dropped" })} className="opacity-0 group-hover:opacity-100 hover:text-destructive focus-visible:opacity-100">
              <X />
            </IconAction>
          )}
        </div>
      </div>
      {finishing && (
        <form
          className="mt-3 ml-7 rounded-md border bg-card p-3"
          onSubmit={(e) => {
            e.preventDefault();
            update.mutate({ id: item.id, status: "done", ...(takeaway.trim() && { takeaway: takeaway.trim() }) });
            setFinishing(false);
          }}
        >
          {item.checkQuestions.length > 0 && (
            <>
              <p className="mb-1.5 text-xs font-medium text-muted-foreground">Check yourself</p>
              <ol className="mb-3 list-decimal space-y-1 pl-4 text-[13px] text-foreground marker:text-muted-foreground">
                {item.checkQuestions.map((q, i) => (
                  <li key={i}>{q}</li>
                ))}
              </ol>
            </>
          )}
          <div className="flex gap-2">
            <Input
              autoFocus
              placeholder={item.checkQuestions.length ? "Answer in your own words (optional)" : "One thing you'll remember (optional)"}
              value={takeaway}
              onChange={(e) => setTakeaway(e.target.value)}
            />
            <Button type="submit" variant="primary">
              Mark done
            </Button>
          </div>
        </form>
      )}
      {update.error && (
        <div className="mt-2 ml-7">
          <ErrorNote error={update.error} />
        </div>
      )}
    </li>
  );
}

function TrackCard({ t, items }: { t: LearningResponse["overview"]["tracks"][number]; items: LearningItem[] }) {
  const qc = useQueryClient();
  const toggle = useMutation({
    mutationFn: (v: { i: number; done: boolean }) => api.patch(`/api/learning/tracks/${t.id}`, v.done ? { reopenMilestones: [v.i] } : { completeMilestones: [v.i] }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["learning"] }),
  });
  const pause = useMutation({ mutationFn: () => api.patch(`/api/learning/tracks/${t.id}`, { status: "paused" }), onSuccess: () => qc.invalidateQueries() });
  const suggest = useMutation({ mutationFn: () => api.post<LearningItem[]>(`/api/learning/tracks/${t.id}/suggest`), onSuccess: () => qc.invalidateQueries({ queryKey: ["learning"] }) });
  const queue = items.filter((i) => i.trackId === t.id && (i.status === "queued" || i.status === "in_progress"));
  const session = queue.find((i) => i.status === "in_progress" && i.sessionGoal);
  const unlinked = queue.filter((i) => i.milestoneIndex === null || !t.roadmap[i.milestoneIndex]);
  const done = t.roadmap.filter((m) => m.done).length;
  const full = queue.length >= 5;
  return (
    <section className="flex flex-col overflow-hidden rounded-lg border bg-card text-card-foreground shadow-xs">
      <header className="flex items-start gap-3 px-5 pt-4 pb-3">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold tracking-tight">{t.title}</h3>
          {t.why && <p className="mt-0.5 text-[13px] text-muted-foreground">{t.why}</p>}
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <span>
              <Badge tone={full ? "warn" : "neutral"} className="tabular">
                {queue.length}/5 queued
              </Badge>
            </span>
          </TooltipTrigger>
          <TooltipContent>{full ? "Queue is full: finish or drop something first" : "Up to 5 items queued per track"}</TooltipContent>
        </Tooltip>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <UIButton variant="ghost" size="icon-xs" className="-mr-1 size-7 text-muted-foreground" aria-label={`${t.title} actions`}>
              <MoreHorizontal />
            </UIButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onSelect={() => suggest.mutate()} disabled={suggest.isPending}>
              <Sparkles /> Suggest next
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => pause.mutate()} disabled={pause.isPending}>
              <Pause /> Pause track
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <div className="flex-1 space-y-4 px-5 pb-4">
        {session && (
          <div className="rounded-md border border-l-2 border-l-brand bg-muted/40 px-3 py-2.5">
            <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Target className="size-3.5" /> Session goal
            </p>
            <p className="text-[13px] leading-relaxed text-foreground">{session.sessionGoal}</p>
            <p className="mt-1 truncate text-xs text-muted-foreground">{session.title}</p>
          </div>
        )}

        {t.roadmap.length > 0 && (
          <div>
            <div className="mb-2 flex items-center gap-3">
              <p className="text-xs font-medium text-muted-foreground">Roadmap</p>
              <Progress value={(done / t.roadmap.length) * 100} className="h-1 flex-1 bg-muted [&>*]:bg-brand" aria-label="Milestones done" />
              <span className="tabular font-mono text-xs text-muted-foreground">
                {done}/{t.roadmap.length}
              </span>
            </div>
            <ol className="space-y-0.5">
              {t.roadmap.map((m, i) => {
                const current = i === t.currentMilestone;
                const mine = queue.filter((q) => q.milestoneIndex === i);
                const counts = t.milestoneItems[i] ?? { open: 0, done: 0 };
                const ready = current && counts.open === 0 && counts.done > 0;
                return (
                  <li key={i} className={cn("rounded-md px-2 py-1.5", current && "bg-muted/60")}>
                    <div className="flex items-center gap-2">
                      <button
                        className="group/ms flex min-w-0 items-center gap-2.5 text-left text-sm"
                        onClick={() => toggle.mutate({ i, done: m.done })}
                        title={m.done ? "Reopen" : "Mark done"}
                      >
                        {m.done ? (
                          <CircleCheck className="size-4 shrink-0 text-muted-foreground" />
                        ) : current ? (
                          <CircleDot className="size-4 shrink-0 text-brand" />
                        ) : (
                          <Circle className="size-4 shrink-0 text-muted-foreground/50 group-hover/ms:text-muted-foreground" />
                        )}
                        <span className={cn("truncate", m.done && "text-muted-foreground line-through decoration-muted-foreground/40", current && "font-medium")}>{m.title}</span>
                      </button>
                      {current && <Badge tone="accent">Now</Badge>}
                      {(counts.open > 0 || counts.done > 0) && (
                        <span className="tabular ml-auto shrink-0 text-xs text-muted-foreground">
                          {counts.done} done{counts.open ? ` · ${counts.open} open` : ""}
                        </span>
                      )}
                    </div>
                    {ready && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 pl-[26px] text-xs text-muted-foreground">
                        Everything for this milestone is finished.
                        <Button size="sm" className="h-7" onClick={() => toggle.mutate({ i, done: false })}>
                          <Check /> Mark done
                        </Button>
                      </div>
                    )}
                    {current && !ready && mine.length === 0 && <p className="mt-0.5 pl-[26px] text-xs text-muted-foreground">Nothing queued for this milestone yet. Try Suggest next.</p>}
                    {mine.length > 0 && (
                      <ul className="mt-1 ml-[18px] divide-y divide-border/60">
                        {mine.map((it) => (
                          <ItemRow key={it.id} item={it} />
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ol>
          </div>
        )}

        {t.roadmap.length === 0 ? (
          queue.length ? (
            <ul className="divide-y divide-border/60">
              {queue.map((i) => (
                <ItemRow key={i.id} item={i} />
              ))}
            </ul>
          ) : (
            <Empty icon={<Inbox />}>Queue empty.</Empty>
          )
        ) : unlinked.length ? (
          <div>
            <p className="mb-1 text-xs font-medium text-muted-foreground">Not tied to a milestone</p>
            <ul className="divide-y divide-border/60">
              {unlinked.map((i) => (
                <ItemRow key={i.id} item={i} />
              ))}
            </ul>
          </div>
        ) : (
          !queue.length && <Empty icon={<Inbox />}>Queue empty.</Empty>
        )}

        {suggest.data && (
          <p className="text-xs text-muted-foreground">{suggest.data.length ? `${suggest.data.length} new suggestions are waiting for your OK.` : "Nothing new worth adding right now."}</p>
        )}
        {(suggest.error || toggle.error || pause.error) && <ErrorNote error={suggest.error ?? toggle.error ?? pause.error} />}
      </div>

      <footer className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t bg-muted/30 px-5 py-2.5">
        <Button size="sm" className="h-7 bg-card" onClick={() => suggest.mutate()} loading={suggest.isPending} title="Searches the web for the next milestone; suggestions wait for your OK">
          {!suggest.isPending && <Sparkles />} Suggest next
        </Button>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-1.5 text-xs text-muted-foreground [&>*+*]:before:mr-1.5 [&>*+*]:before:text-muted-foreground/50 [&>*+*]:before:content-['·']">
          <TrackRetention trackId={t.id} />
          {t.backlog > 0 && <span>{t.backlog} in backlog</span>}
          <span>{t.lastProgressAt ? `Progress ${relative(t.lastProgressAt)}` : "Not started"}</span>
        </div>
      </footer>
    </section>
  );
}

function NewTrack() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [why, setWhy] = useState("");
  const [milestones, setMilestones] = useState("");
  const create = useMutation({
    mutationFn: () => api.post("/api/learning/tracks", { title, why: why || undefined, milestones: milestones.split("\n").map((m) => m.trim()).filter(Boolean) }),
    onSuccess: () => {
      setOpen(false);
      setTitle("");
      setWhy("");
      setMilestones("");
      void qc.invalidateQueries();
    },
  });
  return (
    <>
      <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
        <Plus /> New track
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>New learning track</DialogTitle>
            <DialogDescription>Tip: ask Steward in chat to draft a roadmap for you.</DialogDescription>
          </DialogHeader>
          <form
            id="new-track"
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (title.trim()) create.mutate();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="track-title">Topic</Label>
              <Input id="track-title" placeholder="What do you want to learn?" value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="track-why">Why it matters</Label>
              <Input id="track-why" placeholder="Optional" value={why} onChange={(e) => setWhy(e.target.value)} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="track-milestones">Milestones</Label>
              <Textarea
                id="track-milestones"
                rows={5}
                placeholder={"One per line, e.g.\nOwnership & borrowing\nTraits & generics\nBuild a CLI"}
                value={milestones}
                onChange={(e) => setMilestones(e.target.value)}
              />
            </div>
            <ErrorNote error={create.error} />
          </form>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form="new-track" disabled={!title.trim()} loading={create.isPending}>
              Create track
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Where learning stands: four figures in one bordered strip. */
function Figures({ data }: { data: LearningResponse }) {
  const { data: recall } = useRecall();
  const tracks = data.overview.tracks;
  const queued = tracks.reduce((n, t) => n + t.queued, 0);
  const backlog = data.items.filter((i) => i.status === "backlog").length;
  const milestones = tracks.reduce((n, t) => n + t.roadmap.length, 0);
  const milestonesDone = tracks.reduce((n, t) => n + t.roadmap.filter((m) => m.done).length, 0);
  const cell = "min-w-0 px-5 py-4";
  const value = "tabular mt-1 text-2xl font-semibold tracking-tight";
  const sub = "text-base font-normal text-muted-foreground";
  const hint = "mt-0.5 truncate text-xs text-muted-foreground";
  return (
    <div className="mb-6 grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border shadow-xs lg:grid-cols-4 [&>*]:bg-card">
      <div className={cell}>
        <p className="text-xs font-medium text-muted-foreground">Active tracks</p>
        <p className={value}>
          {tracks.length}
          <span className={sub}> / 3</span>
        </p>
        <p className={hint}>{milestones ? `${milestonesDone} of ${milestones} milestones done` : "no roadmaps yet"}</p>
      </div>
      <div className={cell}>
        <p className="text-xs font-medium text-muted-foreground">In queue</p>
        <p className={value}>{queued}</p>
        <p className={hint}>{backlog ? `${backlog} waiting in the backlog` : "backlog is clear"}</p>
      </div>
      <div className={cell}>
        <p className="text-xs font-medium text-muted-foreground">Finished this week</p>
        <p className={value}>{data.overview.finishedThisWeek}</p>
        <p className={hint}>{data.takeaways.length ? `${plural(data.takeaways.length, "takeaway")} saved` : "note a takeaway when you finish"}</p>
      </div>
      <div className={cell}>
        <p className="text-xs font-medium text-muted-foreground">To review today</p>
        <p className={value}>{recall ? recall.due.length : "—"}</p>
        <p className={hint}>
          {recall?.status.retention != null ? `${Math.round(recall.status.retention * 100)}% average recall` : recall?.status.total ? `${plural(recall.status.total, "card")}, none reviewed yet` : "no recall cards yet"}
        </p>
      </div>
    </div>
  );
}

export function Learning() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useLearning();
  const [url, setUrl] = useState("");
  const [note, setNote] = useState("");
  const save = useMutation({
    mutationFn: () => api.post<{ duplicate: boolean }>("/api/learning/links", { url, note: note || undefined }),
    onSuccess: () => {
      setUrl("");
      setNote("");
      void qc.invalidateQueries({ queryKey: ["learning"] });
    },
  });

  if (isLoading) return <Spinner />;
  if (error || !data) return <ErrorNote error={error} />;
  const suggested = data.items.filter((i) => i.status === "suggested");
  const backlog = data.items.filter((i) => i.status === "backlog");
  const active = data.overview.tracks;

  return (
    <>
      <PageHeader
        title="Learning"
        subtitle="Up to 3 tracks and 5 queued items per track; everything else waits in the backlog. Share any link with Steward to save it."
        actions={<NewTrack />}
      />

      <Figures data={data} />

      <form
        className="mb-6 flex flex-wrap items-center gap-2 rounded-lg border bg-card p-2 shadow-xs"
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim()) save.mutate();
        }}
      >
        <div className="relative min-w-64 flex-[2]">
          <Link2 className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input className="border-transparent pl-9 shadow-none dark:bg-transparent" placeholder="Paste a link: article, video, course, repo…" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Link" />
        </div>
        <div className="hidden h-5 w-px bg-border sm:block" aria-hidden />
        <Input className="min-w-40 flex-1 border-transparent shadow-none dark:bg-transparent" placeholder="Why save it? (optional)" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
        <Button variant="primary" type="submit" loading={save.isPending} disabled={!url.trim()}>
          Save link
        </Button>
      </form>
      {(save.data?.duplicate || save.error) && (
        <div className="-mt-4 mb-6">
          {save.data?.duplicate && <p className="text-xs text-muted-foreground">Already saved.</p>}
          <ErrorNote error={save.error} />
        </div>
      )}

      {suggested.length > 0 && (
        <Card className="mb-6">
          <CardTitle icon={<Lightbulb />} description="Found for your tracks. Nothing is queued until you accept it." action={<Badge tone="accent">{suggested.length}</Badge>}>
            Suggestions waiting for your OK
          </CardTitle>
          <ul className="divide-y divide-border/60">
            {suggested.map((i) => (
              <ItemRow key={i.id} item={i} />
            ))}
          </ul>
        </Card>
      )}

      {active.length === 0 ? (
        <Card className="mb-6">
          <Empty icon={<GraduationCap />}>No learning tracks yet. Create one, or tell Steward “I want to learn Rust” and it will propose a roadmap.</Empty>
        </Card>
      ) : (
        <div className="mb-6 grid items-start gap-6 lg:grid-cols-2">
          {active.map((t) => (
            <TrackCard key={t.id} t={t} items={data.items} />
          ))}
        </div>
      )}

      <div className="mb-6">
        <ReviewDeck />
      </div>

      <div className="mb-6 grid items-start gap-6 lg:grid-cols-3">
        <Card className="min-w-0 lg:col-span-2">
          <CardTitle
            icon={<Inbox />}
            description="Saved for later. Pick a track to queue an item."
            action={
              <>
                {data.overview.staleBacklog > 0 && <Badge tone="warn">{data.overview.staleBacklog} older than 30 days</Badge>}
                <Badge className="tabular">{backlog.length}</Badge>
              </>
            }
          >
            Backlog
          </CardTitle>
          {backlog.length ? (
            <ul className="-mr-2 max-h-[28rem] divide-y divide-border/60 overflow-y-auto pr-2">
              {backlog.map((i) => (
                <ItemRow key={i.id} item={i} showTrack tracks={data.tracks.filter((t) => t.status === "active")} />
              ))}
            </ul>
          ) : (
            <Empty icon={<Inbox />}>Backlog is clear.</Empty>
          )}
        </Card>
        <Card className="min-w-0">
          <CardTitle icon={<BookOpen />} action={<span className="tabular text-xs text-muted-foreground">{data.overview.finishedThisWeek} this week</span>}>
            Takeaways
          </CardTitle>
          {data.takeaways.length ? (
            <ul className="divide-y divide-border/60">
              {data.takeaways.map((i) => (
                <li key={i.id} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 truncate text-sm font-medium">{i.title}</p>
                    {i.finishedAt && <span className="shrink-0 text-xs text-muted-foreground">{relative(i.finishedAt)}</span>}
                  </div>
                  <p className="mt-1.5 border-l-2 pl-3 text-[13px] leading-relaxed text-muted-foreground">{i.takeaway}</p>
                </li>
              ))}
            </ul>
          ) : (
            <Empty icon={<BookOpen />}>Finish something and note one takeaway: it's how learning sticks.</Empty>
          )}
        </Card>
      </div>

      <Sources tracks={data.tracks} />
    </>
  );
}
