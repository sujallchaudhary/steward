/**
 * Spaced-recall review deck (FSRS, scheduled on the server): one due card at a time,
 * reveal, then rate Again / Hard / Good / Easy. Keyboard: space reveals, 1-4 rate.
 * The server caps the list at the daily review limit (weakest first); the deck never shows two cards
 * of the same item back to back. After a miss it shows the whole takeaway, its source and one related
 * note. Leeches (paused after too many lapses) get Rewrite / Split / Drop.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, CircleCheck, Layers, Pencil, Scissors, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button as UIButton } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Progress } from "@/components/ui/progress";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type LeechCard, type MissedCardContext, type RecallRateResult, type RecallRating, type RecallResponse, type RecallReveal, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Badge, Button, Empty, ErrorNote, Input, cn } from "./ui.tsx";

const RATINGS: Array<{ key: RecallRating; label: string; dot: string }> = [
  { key: "again", label: "Again", dot: "bg-danger" },
  { key: "hard", label: "Hard", dot: "bg-warning" },
  { key: "good", label: "Good", dot: "bg-success" },
  { key: "easy", label: "Easy", dot: "bg-info" },
];

export function useRecall() {
  return useQuery({ queryKey: ["recall"], queryFn: () => api.get<RecallResponse>("/api/recall") });
}

const pct = (r: number) => `${Math.round(r * 100)}%`;

function interval(days: number): string {
  if (days < 1 / 24) return `${Math.max(1, Math.round(days * 1440))}m`;
  if (days < 1) return `${Math.round(days * 24)}h`;
  if (days < 60) return `${Math.round(days)}d`;
  if (days < 730) return `${Math.round(days / 30)}mo`;
  return `${Math.round(days / 365)}y`;
}

/**
 * Per-track progress for the track cards, without streaks: knowledge retained (sum of recall
 * probabilities), true retention (reviews not "again" over 30 days) and cards due.
 * Renders nothing until the track has cards.
 */
export function TrackRetention({ trackId }: { trackId: string }) {
  const { data } = useRecall();
  const t = data?.status.tracks.find((x) => x.trackId === trackId);
  if (!t) return null;
  const parts = [
    t.reviewed ? `${t.retained.toFixed(1)}/${t.cards} retained` : `${t.cards} to recall`,
    ...(t.trueRetention !== null ? [`${pct(t.trueRetention)} remembered`] : []),
    ...(t.due ? [`${t.due} due`] : []),
  ];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="tabular cursor-default">{parts.join(" · ")}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-72">
        Knowledge retained: the sum of your estimated chances of recalling each of the {t.cards} cards today (FSRS).
        {t.trueRetention !== null ? ` Remembered: ${t.reviews30} reviews in the last 30 days not rated "again".` : ""}
        {t.due ? ` ${t.due} cards due now.` : ""}
      </TooltipContent>
    </Tooltip>
  );
}

/** After a miss: the whole takeaway, where it came from, and one related note (no model call). */
function MissedPanel({ m, onClose }: { m: MissedCardContext; onClose: () => void }) {
  return (
    <div className="border-b bg-muted/40 px-5 py-3.5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">Worth a second look</p>
          {m.takeaway && <p className="text-sm leading-relaxed text-foreground">{m.takeaway}</p>}
          <p className="text-xs text-muted-foreground">
            From{" "}
            {m.url ? (
              <a href={m.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-0.5 font-medium text-foreground underline-offset-2 hover:underline">
                {m.itemTitle}
                <ArrowUpRight className="size-3" />
              </a>
            ) : (
              <span className="font-medium text-foreground">{m.itemTitle}</span>
            )}
          </p>
          {m.related && (
            <p className="text-xs text-muted-foreground">
              Related: <span className="font-medium text-foreground">{m.related.title}</span>
              {m.related.text ? ` · ${m.related.text}` : ""}
            </p>
          )}
        </div>
        <UIButton variant="ghost" size="icon-xs" onClick={onClose} aria-label="Dismiss" className="text-muted-foreground">
          <X />
        </UIButton>
      </div>
    </div>
  );
}

/** A paused leech: Rewrite (your own words), Split (two smaller cards), Drop. */
function LeechRow({ leech }: { leech: LeechCard }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [prompt, setPrompt] = useState(leech.prompt);
  const [answer, setAnswer] = useState(leech.answer);
  const done = () => void qc.invalidateQueries({ queryKey: ["recall"] });
  const rewrite = useMutation({ mutationFn: () => api.post(`/api/recall/${leech.id}/rewrite`, { prompt, answer }), onSuccess: done });
  const split = useMutation({ mutationFn: () => api.post(`/api/recall/${leech.id}/split`), onSuccess: done });
  const drop = useMutation({ mutationFn: () => api.post(`/api/recall/${leech.id}/drop`), onSuccess: done });
  return (
    <li className="group px-5 py-3 transition-colors hover:bg-muted/40">
      <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {leech.trackTitle ? `${leech.trackTitle} · ` : ""}
          {leech.itemTitle}
        </span>
        <Badge tone="warn" className="ml-auto">
          Missed {leech.lapses}×
        </Badge>
      </div>
      {editing ? (
        <form
          className="mt-2 space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (prompt.trim().length >= 3) rewrite.mutate();
          }}
        >
          <Input value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="One clear question, one idea" aria-label="Question" autoFocus />
          <Input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Short answer, in your words" aria-label="Answer" />
          <div className="flex gap-2">
            <Button size="sm" variant="primary" type="submit" loading={rewrite.isPending} disabled={prompt.trim().length < 3}>
              Save card
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium leading-snug">{leech.prompt}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{leech.answer}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)} title="Word it so it asks one thing">
              <Pencil /> Rewrite
            </Button>
            <Button size="sm" variant="ghost" onClick={() => split.mutate()} loading={split.isPending} title="Two smaller cards from your takeaway">
              {!split.isPending && <Scissors />} Split
            </Button>
            <AlertDialog>
              <Tooltip>
                <TooltipTrigger asChild>
                  <AlertDialogTrigger asChild>
                    <UIButton variant="ghost" size="icon-sm" disabled={drop.isPending} aria-label="Drop card" className="text-muted-foreground hover:text-destructive">
                      <Trash2 />
                    </UIButton>
                  </AlertDialogTrigger>
                </TooltipTrigger>
                <TooltipContent>Drop: stop asking it for good</TooltipContent>
              </Tooltip>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Drop this card?</AlertDialogTitle>
                  <AlertDialogDescription>Steward will stop asking “{leech.prompt}”. Your takeaway and its other cards stay.</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep it</AlertDialogCancel>
                  <AlertDialogAction variant="destructive" onClick={() => drop.mutate()}>
                    Drop card
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        </div>
      )}
      <ErrorNote error={rewrite.error ?? split.error ?? drop.error} />
    </li>
  );
}

export function ReviewDeck() {
  const qc = useQueryClient();
  const { data, error } = useRecall();
  const [lastItem, setLastItem] = useState<string | null>(null);
  const [missed, setMissed] = useState<MissedCardContext | null>(null);
  // Siblings (cards of the same item) never come back to back.
  const card = data?.due.find((c) => c.itemId !== lastItem) ?? data?.due[0];
  const [revealed, setRevealed] = useState<RecallReveal | null>(null);
  const shown = revealed && card && revealed.id === card.id ? revealed : null;

  const reveal = useMutation({
    mutationFn: (id: string) => api.post<RecallReveal>(`/api/recall/${id}/reveal`),
    onSuccess: setRevealed,
  });
  const rate = useMutation({
    mutationFn: (v: { id: string; rating: RecallRating }) => api.post<RecallRateResult>(`/api/recall/${v.id}/rate`, { rating: v.rating }),
    onSuccess: (r) => {
      setRevealed(null);
      setLastItem(r.itemId);
      setMissed(r.missed && !r.leech ? r.missed : null);
      void qc.invalidateQueries({ queryKey: ["recall"] });
    },
  });

  const doReveal = useCallback(() => {
    if (card && !shown && !reveal.isPending) reveal.mutate(card.id);
  }, [card, shown, reveal]);
  const doRate = useCallback(
    (rating: RecallRating) => {
      if (card && shown && !rate.isPending) rate.mutate({ id: card.id, rating });
    },
    [card, shown, rate],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || (el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(el.tagName)))) return;
      if (e.key === " " && card && !shown) {
        e.preventDefault();
        doReveal();
      }
      const n = ["1", "2", "3", "4"].indexOf(e.key);
      if (n >= 0 && shown) {
        e.preventDefault();
        doRate(RATINGS[n]!.key);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [card, shown, doReveal, doRate]);

  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  const s = data.status;
  const capped = s.leftToday === 0 && s.due > 0;
  const left = data.due.length;
  const reviewed = s.reviewedToday;
  const session = reviewed + left;

  return (
    <section className="overflow-hidden rounded-lg border bg-card text-card-foreground shadow-xs">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-5 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Layers className="size-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold tracking-tight">Review</h2>
          <span className="tabular text-xs text-muted-foreground">
            {left} left today{s.due > left ? ` · ${s.due} due` : ""}
          </span>
        </div>
        <div className="ml-auto flex items-center gap-3">
          {session > 0 && (
            <div className="flex items-center gap-2">
              <span className="tabular font-mono text-xs text-muted-foreground">
                {reviewed}/{session}
              </span>
              <Progress value={(reviewed / session) * 100} className="h-1 w-24 bg-muted [&>*]:bg-brand" aria-label="Reviewed today" />
            </div>
          )}
          {s.retention !== null && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex cursor-default items-center gap-1.5 text-xs text-muted-foreground">
                  Recall <span className="tabular font-mono font-medium text-foreground">{pct(s.retention)}</span>
                </span>
              </TooltipTrigger>
              <TooltipContent>Mean estimated recall across your reviewed cards (target {pct(s.desiredRetention)})</TooltipContent>
            </Tooltip>
          )}
        </div>
      </header>

      {missed && <MissedPanel m={missed} onClose={() => setMissed(null)} />}

      {!card ? (
        <Empty icon={<CircleCheck />}>
          {capped
            ? `That's today's ${s.dailyCap} reviews. The other ${s.due} wait for tomorrow (change the daily cap in Settings).`
            : s.total
              ? `All caught up.${s.nextDueAt ? ` Next card ${relative(s.nextDueAt)}.` : ""}`
              : "No cards yet. Each takeaway you save becomes recall cards, asked again just before you'd forget them."}
        </Empty>
      ) : (
        <div>
          <div className="mx-auto flex min-h-56 max-w-2xl flex-col justify-center px-6 py-8 text-center">
            <p className="mb-3 truncate text-xs text-muted-foreground">
              {card.trackTitle ? `${card.trackTitle} · ` : ""}
              {card.itemTitle}
            </p>
            <p className="text-lg font-medium leading-snug tracking-tight text-balance">{card.prompt}</p>
            {shown && (
              <div className="animate-enter mt-6 border-t pt-6">
                <p className="text-[15px] leading-relaxed text-pretty text-muted-foreground">{shown.answer}</p>
              </div>
            )}
            {card.lapses > 0 && <p className="mt-5 text-xs text-muted-foreground">Forgotten {card.lapses}× before</p>}
          </div>

          <div className="border-t bg-muted/30 px-5 py-3">
            {shown ? (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {RATINGS.map((r, i) => (
                  <UIButton
                    key={r.key}
                    variant="outline"
                    onClick={() => doRate(r.key)}
                    disabled={rate.isPending}
                    className="h-auto justify-between gap-3 bg-card px-3 py-2"
                    title={`Press ${i + 1}`}
                  >
                    <span className="flex items-center gap-2">
                      <span className={cn("size-1.5 rounded-full", r.dot)} aria-hidden />
                      <span className="text-sm font-medium">{r.label}</span>
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="tabular font-mono text-xs font-normal text-muted-foreground">{interval(shown.intervals[r.key])}</span>
                      <Kbd className="border bg-background font-mono">{i + 1}</Kbd>
                    </span>
                  </UIButton>
                ))}
              </div>
            ) : (
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground">Answer in your head first, then reveal.</p>
                <Button variant="primary" onClick={doReveal} loading={reveal.isPending}>
                  Show answer
                  <Kbd className="bg-primary-foreground/15 text-primary-foreground/80">Space</Kbd>
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
      {(reveal.error || rate.error) && (
        <div className="px-5 pb-3">
          <ErrorNote error={reveal.error ?? rate.error} />
        </div>
      )}

      {data.leeches.length > 0 && (
        <div className="border-t">
          <div className="px-5 pt-4 pb-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold tracking-tight">
              Paused cards <Badge>{data.leeches.length}</Badge>
            </h3>
            <p className="mt-0.5 text-[13px] text-muted-foreground">These keep slipping. Usually a card asks for too much at once or is worded vaguely. Fix it or let it go.</p>
          </div>
          <ul className="divide-y divide-border/60 pb-1">
            {data.leeches.map((l) => (
              <LeechRow key={l.id} leech={l} />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
