/**
 * Spaced-recall review deck (FSRS, scheduled on the server): one due card at a time,
 * reveal, then rate Again / Hard / Good / Easy. Keyboard: space reveals, 1-4 rate.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Brain } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { type RecallRating, type RecallResponse, type RecallReveal, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, cn } from "./ui.tsx";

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

/** Small per-track retention label for the track cards. Renders nothing until the track has cards. */
export function TrackRetention({ trackId }: { trackId: string }) {
  const { data } = useRecall();
  const t = data?.status.tracks.find((x) => x.trackId === trackId);
  if (!t) return null;
  return (
    <span title={`${t.cards} recall cards, ${t.due} due. Estimated chance you'd recall a takeaway today (FSRS).`}>
      {t.retention === null ? `${t.cards} to recall` : `recall ${pct(t.retention)}`}
      {t.due ? ` (${t.due} due)` : ""} ·{" "}
    </span>
  );
}

export function ReviewDeck() {
  const qc = useQueryClient();
  const { data, error } = useRecall();
  const card = data?.due[0];
  const [revealed, setRevealed] = useState<RecallReveal | null>(null);
  const shown = revealed && card && revealed.id === card.id ? revealed : null;

  const reveal = useMutation({
    mutationFn: (id: string) => api.post<RecallReveal>(`/api/recall/${id}/reveal`),
    onSuccess: setRevealed,
  });
  const rate = useMutation({
    mutationFn: (v: { id: string; rating: RecallRating }) => api.post(`/api/recall/${v.id}/rate`, { rating: v.rating }),
    onSuccess: () => {
      setRevealed(null);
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

  return (
    <Card>
      <CardTitle
        icon={<Brain className="size-4 text-violet-500" />}
        action={s.retention !== null ? <Badge tone="neutral" title="Mean estimated recall across your reviewed cards">recall {pct(s.retention)}</Badge> : undefined}
      >
        Review · {s.due} due
      </CardTitle>
      {!card ? (
        <Empty>
          {s.total
            ? `All caught up.${s.nextDueAt ? ` Next card ${relative(s.nextDueAt)}.` : ""}`
            : "No cards yet. Each takeaway you save becomes a recall card, asked again just before you'd forget it."}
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
    </Card>
  );
}
