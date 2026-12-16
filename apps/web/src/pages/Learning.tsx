import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Check, Circle, ExternalLink, GraduationCap, Inbox, Lightbulb, Link2, Pause, Play, Plus, Sparkles, Target, X } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, PageHeader, Select, Spinner, Textarea, cn } from "../components/ui.tsx";
import { type LearningItem, type LearningResponse, type Track, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Sources } from "../components/Sources.tsx";
import { ReviewDeck, TrackRetention } from "../components/ReviewDeck.tsx";

const TYPE_ICON: Record<LearningItem["type"], string> = { video: "🎬", article: "📄", course: "🎓", book: "📘", paper: "📑", project: "🛠", podcast: "🎧", other: "📌" };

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

function ItemRow({ item, showTrack, tracks }: { item: LearningItem; showTrack?: boolean; tracks?: Track[] }) {
  const update = useItemUpdate();
  const [finishing, setFinishing] = useState(false);
  const [takeaway, setTakeaway] = useState("");
  return (
    <li className="py-2">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 text-base leading-none" aria-hidden>{TYPE_ICON[item.type]}</span>
        <div className="min-w-0 flex-1">
          <p className="text-sm">
            {item.url ? (
              <a href={item.url} target="_blank" rel="noreferrer noopener" className="hover:underline">
                {item.title} <ExternalLink className="inline size-3 text-stone-400" />
              </a>
            ) : (
              item.title
            )}
          </p>
          <p className="text-xs text-stone-500 dark:text-stone-400">
            {[item.siteName, item.estMin && `${item.estMin} min`, item.status === "in_progress" && "in progress", item.note && `“${item.note}”`].filter(Boolean).join(" · ")}
          </p>
          {item.reason && <p className="mt-0.5 text-xs text-violet-700 dark:text-violet-300">Why: {item.reason}</p>}
        </div>
        {showTrack && tracks && (
          <Select className="h-8 w-36 text-xs" value={item.trackId ?? ""} onChange={(e) => update.mutate({ id: item.id, trackId: e.target.value || null })} aria-label="Track">
            <option value="">No track</option>
            {tracks.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          </Select>
        )}
        <div className="flex shrink-0 gap-1">
          {item.status === "suggested" ? (
            <>
              <Button size="sm" variant="primary" onClick={() => update.mutate({ id: item.id, status: "queued" })}>Accept</Button>
              <Button size="sm" variant="ghost" onClick={() => update.mutate({ id: item.id, status: "rejected" })}>No</Button>
            </>
          ) : item.status === "backlog" ? (
            <Button size="sm" onClick={() => update.mutate({ id: item.id, status: "queued" })} disabled={!item.trackId} title={item.trackId ? "" : "Pick a track first"}>Queue</Button>
          ) : (
            <>
              {item.status === "queued" && (
                <button className="rounded p-1.5 text-stone-500 hover:bg-stone-100 dark:hover:bg-stone-800" onClick={() => update.mutate({ id: item.id, status: "in_progress" })} aria-label="Start">
                  <Play className="size-3.5" />
                </button>
              )}
              {item.status === "in_progress" && (
                <button className="rounded p-1.5 text-stone-500 hover:bg-stone-100 dark:hover:bg-stone-800" onClick={() => update.mutate({ id: item.id, status: "queued" })} aria-label="Pause">
                  <Pause className="size-3.5" />
                </button>
              )}
              <button className="rounded p-1.5 text-emerald-600 hover:bg-stone-100 dark:hover:bg-stone-800" onClick={() => setFinishing(!finishing)} aria-label="Finish">
                <Check className="size-3.5" />
              </button>
            </>
          )}
          {item.status !== "suggested" && (
            <button className="rounded p-1.5 text-stone-300 hover:text-red-500" onClick={() => update.mutate({ id: item.id, status: "dropped" })} aria-label="Drop">
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>
      {finishing && (
        <form
          className="mt-2 flex gap-2 pl-7"
          onSubmit={(e) => {
            e.preventDefault();
            update.mutate({ id: item.id, status: "done", ...(takeaway.trim() && { takeaway: takeaway.trim() }) });
            setFinishing(false);
          }}
        >
          <div className="min-w-0 flex-1">
            {item.checkQuestions.length > 0 && (
              <ol className="mb-1.5 list-decimal space-y-0.5 pl-4 text-xs text-stone-600 dark:text-stone-300">
                {item.checkQuestions.map((q, i) => <li key={i}>{q}</li>)}
              </ol>
            )}
            <Input
              autoFocus
              placeholder={item.checkQuestions.length ? "Answer in your own words (optional)" : "One thing you'll remember (optional)"}
              value={takeaway}
              onChange={(e) => setTakeaway(e.target.value)}
            />
          </div>
          <Button type="submit" variant="primary" className="self-end">Done</Button>
        </form>
      )}
      <ErrorNote error={update.error} />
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
  return (
    <Card className="flex flex-col">
      <div className="mb-1 flex items-start justify-between gap-2">
        <h3 className="flex items-center gap-2 font-medium">
          <GraduationCap className="size-4 text-violet-500" />
          {t.title}
        </h3>
        <Badge tone={queue.length >= 5 ? "warn" : "neutral"}>{queue.length}/5 queued</Badge>
      </div>
      {t.why && <p className="mb-3 text-sm text-stone-600 dark:text-stone-400">{t.why}</p>}
      {session && (
        <div className="mb-3 rounded-[14px] bg-accent-soft px-3 py-2 ring-1 ring-inset ring-amber-200/80 dark:bg-amber-950/40 dark:ring-amber-900">
          <p className="mb-0.5 flex items-center gap-1 text-[11px] font-medium uppercase tracking-[0.06em] text-amber-800 dark:text-amber-200">
            <Target className="size-3" /> Session goal
          </p>
          <p className="text-sm text-stone-800 dark:text-stone-100">{session.sessionGoal}</p>
          <p className="mt-0.5 truncate text-xs text-stone-500 dark:text-stone-400">{session.title}</p>
        </div>
      )}
      {t.roadmap.length > 0 && (
        <div className="mb-3">
          <div className="mb-1.5 flex items-center gap-2 text-xs text-stone-500">
            <span className="tabular-nums">Roadmap {done}/{t.roadmap.length}</span>
            <div className="h-1.5 flex-1 rounded-full bg-stone-100 dark:bg-stone-800">
              <div className="h-1.5 rounded-full bg-violet-500" style={{ width: `${(done / t.roadmap.length) * 100}%` }} />
            </div>
          </div>
          <ol className="space-y-1">
            {t.roadmap.map((m, i) => {
              const current = i === t.currentMilestone;
              const mine = queue.filter((q) => q.milestoneIndex === i);
              const counts = t.milestoneItems[i] ?? { open: 0, done: 0 };
              const ready = current && counts.open === 0 && counts.done > 0;
              return (
                <li key={i} className={cn("rounded-[10px]", current && "bg-accent-soft/60 px-2 py-1.5 ring-1 ring-inset ring-amber-200/80 dark:bg-amber-950/30 dark:ring-amber-900")}>
                  <div className="flex items-center gap-2">
                    <button className="flex min-w-0 items-center gap-2 text-left text-sm" onClick={() => toggle.mutate({ i, done: m.done })} title={m.done ? "Reopen" : "Mark done"}>
                      {m.done ? <Check className="size-3.5 shrink-0 text-emerald-600" /> : <Circle className={cn("size-3.5 shrink-0", current ? "text-accent" : "text-stone-300")} />}
                      <span className={cn(m.done && "text-stone-400 line-through", current && "font-medium")}>{m.title}</span>
                    </button>
                    {current && <Badge tone="accent">Now</Badge>}
                    {(counts.open > 0 || counts.done > 0) && (
                      <span className="ml-auto shrink-0 text-xs tabular-nums text-stone-500">
                        {counts.done} done{counts.open ? ` · ${counts.open} open` : ""}
                      </span>
                    )}
                  </div>
                  {ready && (
                    <p className="mt-1 flex flex-wrap items-center gap-2 pl-5 text-xs text-stone-600 dark:text-stone-300">
                      Everything for this milestone is finished.
                      <Button size="sm" onClick={() => toggle.mutate({ i, done: false })}>Mark done</Button>
                    </p>
                  )}
                  {current && !ready && mine.length === 0 && <p className="mt-0.5 pl-5 text-xs text-stone-500">Nothing queued for this milestone yet. Try Suggest next.</p>}
                  {mine.length > 0 && <ul className="divide-y divide-stone-100 pl-5 dark:divide-stone-800">{mine.map((it) => <ItemRow key={it.id} item={it} />)}</ul>}
                </li>
              );
            })}
          </ol>
        </div>
      )}
      <div className="border-t border-stone-100 pt-2 dark:border-stone-800">
        {t.roadmap.length === 0 ? (
          queue.length ? <ul className="divide-y divide-stone-100 dark:divide-stone-800">{queue.map((i) => <ItemRow key={i.id} item={i} />)}</ul> : <Empty>Queue empty.</Empty>
        ) : unlinked.length ? (
          <>
            <p className="pt-1 text-[11px] font-medium uppercase tracking-[0.06em] text-stone-500">Not tied to a milestone</p>
            <ul className="divide-y divide-stone-100 dark:divide-stone-800">{unlinked.map((i) => <ItemRow key={i.id} item={i} />)}</ul>
          </>
        ) : (
          !queue.length && <Empty>Queue empty.</Empty>
        )}
      </div>
      <div className="mt-auto flex flex-wrap items-center gap-2 pt-3 text-xs text-stone-500">
        <Button size="sm" onClick={() => suggest.mutate()} loading={suggest.isPending} title="Searches the web for the next milestone; suggestions wait for your OK">
          <Sparkles className="size-3.5" /> Suggest next
        </Button>
        <Button size="sm" variant="ghost" onClick={() => pause.mutate()}>Pause track</Button>
        <span className="ml-auto">
          <TrackRetention trackId={t.id} />
          {t.backlog ? `${t.backlog} in backlog · ` : ""}
          {t.lastProgressAt ? `progress ${relative(t.lastProgressAt)}` : "not started"}
        </span>
      </div>
      {suggest.data && <p className="mt-2 text-xs text-stone-500">{suggest.data.length ? `${suggest.data.length} new suggestions above.` : "Nothing new worth adding right now."}</p>}
      <ErrorNote error={suggest.error ?? toggle.error} />
    </Card>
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
  if (!open) return <Button onClick={() => setOpen(true)}><Plus className="size-4" /> New track</Button>;
  return (
    <Card className="mb-5">
      <CardTitle>New learning track</CardTitle>
      <p className="-mt-2 mb-3 text-xs text-stone-500">Tip: ask Steward in chat to draft a roadmap for you.</p>
      <div className="grid gap-2 md:grid-cols-2">
        <Input placeholder="What do you want to learn?" value={title} onChange={(e) => setTitle(e.target.value)} />
        <Input placeholder="Why does it matter?" value={why} onChange={(e) => setWhy(e.target.value)} />
        <Textarea rows={4} className="md:col-span-2" placeholder={"Milestones, one per line\ne.g. Ownership & borrowing\nTraits & generics\nBuild a CLI"} value={milestones} onChange={(e) => setMilestones(e.target.value)} />
      </div>
      <div className="mt-3 flex gap-2">
        <Button variant="primary" onClick={() => create.mutate()} disabled={!title.trim()} loading={create.isPending}>Create</Button>
        <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
      <ErrorNote error={create.error} />
    </Card>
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
        subtitle="Up to 3 tracks, 5 items queued per track. Everything else waits in the backlog. Share any link to your Steward bot to save it."
        actions={<NewTrack />}
      />

      <Card className="mb-5">
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim()) save.mutate();
          }}
        >
          <div className="relative min-w-64 flex-[2]">
            <Link2 className="absolute left-3 top-2.5 size-4 text-stone-400" />
            <Input className="pl-9" placeholder="Paste a link (article, video, course, repo…)" value={url} onChange={(e) => setUrl(e.target.value)} />
          </div>
          <Input className="min-w-40 flex-1" placeholder="Why save it? (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
          <Button variant="primary" type="submit" loading={save.isPending} disabled={!url.trim()}>Save</Button>
        </form>
        {save.data?.duplicate && <p className="mt-2 text-xs text-stone-500">Already saved.</p>}
        <ErrorNote error={save.error} />
      </Card>

      {suggested.length > 0 && (
        <Card className="mb-5 ring-violet-200 dark:ring-violet-900">
          <CardTitle icon={<Lightbulb className="size-4 text-violet-500" />}>Suggestions waiting for your OK</CardTitle>
          <ul className="divide-y divide-stone-100 dark:divide-stone-800">{suggested.map((i) => <ItemRow key={i.id} item={i} />)}</ul>
        </Card>
      )}

      {active.length === 0 ? (
        <Card className="mb-5">
          <Empty>No learning tracks yet. Create one, or tell Steward “I want to learn Rust” and it will propose a roadmap.</Empty>
        </Card>
      ) : (
        <div className="mb-5 grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
          {active.map((t) => <TrackCard key={t.id} t={t} items={data.items} />)}
        </div>
      )}

      <div className="mb-5"><ReviewDeck /></div>

      <div className="mb-5"><Sources tracks={data.tracks} /></div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardTitle icon={<Inbox className="size-4 text-stone-500" />} action={data.overview.staleBacklog ? <Badge tone="warn">{data.overview.staleBacklog} older than 30 days</Badge> : undefined}>
            Backlog · {backlog.length}
          </CardTitle>
          {backlog.length ? (
            <ul className="max-h-[28rem] divide-y divide-stone-100 overflow-y-auto dark:divide-stone-800">
              {backlog.map((i) => <ItemRow key={i.id} item={i} showTrack tracks={data.tracks.filter((t) => t.status === "active")} />)}
            </ul>
          ) : (
            <Empty>Backlog is clear.</Empty>
          )}
        </Card>
        <Card>
          <CardTitle icon={<BookOpen className="size-4 text-emerald-600" />}>Takeaways · {data.overview.finishedThisWeek} finished this week</CardTitle>
          {data.takeaways.length ? (
            <ul className="space-y-3">
              {data.takeaways.map((i) => (
                <li key={i.id} className="text-sm">
                  <p className="font-medium">{i.title}</p>
                  <p className="text-stone-600 dark:text-stone-300">“{i.takeaway}”</p>
                  {i.finishedAt && <p className="text-xs text-stone-400">{relative(i.finishedAt)}</p>}
                </li>
              ))}
            </ul>
          ) : (
            <Empty>Finish something and note one takeaway: it's how learning sticks.</Empty>
          )}
        </Card>
      </div>
    </>
  );
}
