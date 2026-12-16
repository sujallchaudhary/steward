/**
 * Spaced-recall review deck (FSRS, scheduled on the server): one due card at a time,
 * reveal, then rate Again / Hard / Good / Easy. Keyboard: space reveals, 1-4 rate.
 * The server caps the list at the daily review limit (weakest first); the deck never shows two cards
 * of the same item back to back. After a miss it shows the whole takeaway, its source and one related
 * note. Leeches (paused after too many lapses) get Rewrite / Split / Drop.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Brain, ExternalLink, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { type LeechCard, type MissedCardContext, type RecallRateResult, type RecallRating, type RecallResponse, type RecallReveal, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, cn } from "./ui.tsx";

const RATINGS: Array<{ key: RecallRating; label: string; tone: string }> = [
  { key: "again", label: "Again", tone: "text-red-700 dark:text-red-300" },
  { key: "hard", label: "Hard", tone: "text-amber-800 dark:text-amber-300" },
  { key: "good", label: "Good", tone: "text-emerald-700 dark:text-emerald-300" },
  { key: "easy", label: "Easy", tone: "text-sky-700 dark:text-sky-300" },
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
    t.reviewed ? `${t.retained.toFixed(1)} of ${t.cards} retained` : `${t.cards} to recall`,
    ...(t.trueRetention !== null ? [`${pct(t.trueRetention)} remembered`] : []),
    ...(t.due ? [`${t.due} due`] : []),
  ];
  return (
    <span
      title={`Knowledge retained: the sum of your estimated chances of recalling each of the ${t.cards} cards today (FSRS).${
        t.trueRetention !== null ? ` Remembered: ${t.reviews30} reviews in the last 30 days not rated "again".` : ""
      }${t.due ? ` ${t.due} cards due now.` : ""}`}
    >
      {parts.join(" · ")} ·{" "}
    </span>
  );
}

/** After a miss: the whole takeaway, where it came from, and one related note (no model call). */
function MissedPanel({ m, onClose }: { m: MissedCardContext; onClose: () => void }) {
  return (
    <div className="mb-3 rounded-lg bg-stone-50 px-3 py-2 text-sm dark:bg-stone-800/60">
      <div className="flex items-start gap-2">
        <p className="label mb-1 flex-1">Worth a second look</p>
        <button type="button" onClick={onClose} className="text-stone-400 hover:text-stone-600" aria-label="Dismiss">
          <X className="size-3.5" />
        </button>
      </div>
      {m.takeaway && <p className="text-stone-700 dark:text-stone-200">{m.takeaway}</p>}
      <p className="mt-1 text-xs text-stone-500">
        From{" "}
        {m.url ? (
          <a href={m.url} target="_blank" rel="noreferrer noopener" className="hover:underline">
            {m.itemTitle} <ExternalLink className="inline size-3" />
          </a>
        ) : (
          m.itemTitle
        )}
      </p>
      {m.related && (
        <p className="mt-2 text-xs text-stone-500">
          Related: <span className="font-medium text-stone-600 dark:text-stone-300">{m.related.title}</span>
          {m.related.text ? ` · ${m.related.text}` : ""}
        </p>
      )}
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
    <li className="py-2.5">
      <p className="label mb-0.5">
        {leech.trackTitle ? `${leech.trackTitle} · ` : ""}
        {leech.itemTitle} · slipped {leech.lapses}×
      </p>
      {editing ? (
        <div className="space-y-2">
          <Input value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="One clear question, one idea" aria-label="Question" />
          <Input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Short answer, in your words" aria-label="Answer" />
          <div className="flex gap-2">
            <Button size="sm" variant="primary" onClick={() => rewrite.mutate()} loading={rewrite.isPending} disabled={prompt.trim().length < 3}>
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <>
          <p className="text-sm font-medium leading-snug">{leech.prompt}</p>
          <p className="mt-0.5 text-xs text-stone-500">{leech.answer}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" onClick={() => setEditing(true)} title="Word it so it asks one thing">
              Rewrite
            </Button>
            <Button size="sm" onClick={() => split.mutate()} loading={split.isPending} title="Two smaller cards from your takeaway">
              Split
            </Button>
            <Button size="sm" variant="ghost" onClick={() => drop.mutate()} loading={drop.isPending} title="Stop asking it for good">
              Drop
            </Button>
          </div>
        </>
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

  return (
    <Card>
      <CardTitle
        icon={<Brain className="size-4 text-violet-500" />}
        action={
          s.retention !== null ? (
            <Badge tone="neutral" title={`Mean estimated recall across your reviewed cards (target ${pct(s.desiredRetention)})`}>
              recall {pct(s.retention)}
            </Badge>
          ) : undefined
        }
      >
        Review · {data.due.length} today{s.due > data.due.length ? ` (${s.due} due)` : ""}
      </CardTitle>
      {missed && <MissedPanel m={missed} onClose={() => setMissed(null)} />}
      {!card ? (
        <Empty>
          {capped
            ? `That's today's ${s.dailyCap} reviews. The other ${s.due} wait for tomorrow (change the daily cap in Settings).`
            : s.total
              ? `All caught up.${s.nextDueAt ? ` Next card ${relative(s.nextDueAt)}.` : ""}`
              : "No cards yet. Each takeaway you save becomes recall cards, asked again just before you'd forget them."}
        </Empty>
      ) : (
        <div>
          <p className="label mb-1">{card.trackTitle ? `${card.trackTitle} · ` : ""}{card.itemTitle}</p>
          <p className="text-[15px] font-medium leading-snug">{card.prompt}</p>
          {shown ? (
            <>
              <p className="mt-3 rounded-lg bg-stone-50 px-3 py-2 text-sm text-stone-700 dark:bg-stone-800/60 dark:text-stone-200">{shown.answer}</p>
              <p className="mt-3 mb-1.5 text-xs text-stone-500">How well did you remember it?</p>
              <div className="grid grid-cols-4 gap-2">
                {RATINGS.map((r, i) => (
                  <Button key={r.key} size="sm" onClick={() => doRate(r.key)} disabled={rate.isPending} className="h-auto flex-col py-1.5" title={`Press ${i + 1}`}>
                    <span className={cn("font-semibold", r.tone)}>{r.label}</span>
                    <span className="text-[11px] font-normal text-stone-500">
                      <kbd className="mr-1 font-mono">{i + 1}</kbd>
                      {interval(shown.intervals[r.key])}
                    </span>
                  </Button>
                ))}
              </div>
            </>
          ) : (
            <Button className="mt-3" variant="primary" onClick={doReveal} loading={reveal.isPending}>
              Show answer <kbd className="ml-1 font-mono text-[11px] opacity-70">space</kbd>
            </Button>
          )}
          {card.lapses > 0 && <p className="mt-2 text-xs text-stone-400">Forgotten {card.lapses}× before</p>}
        </div>
      )}
      <ErrorNote error={reveal.error ?? rate.error} />
      {data.leeches.length > 0 && (
        <div className="mt-4 border-t border-[var(--hairline)] pt-3">
          <p className="text-xs font-medium text-stone-600 dark:text-stone-300">Paused: these keep slipping</p>
          <p className="text-xs text-stone-500">Usually a card asks for too much at once or is worded vaguely. Fix it or let it go.</p>
          <ul className="divide-y divide-[var(--hairline)]">
            {data.leeches.map((l) => (
              <LeechRow key={l.id} leech={l} />
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
