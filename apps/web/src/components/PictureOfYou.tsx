/**
 * A picture of you (server: core/services/user-model.ts, brain/src/user-model.ts): weekly hypotheses
 * about how you work, each with the evidence it rests on (numbers computed by code, or your own
 * words). Nothing counts until you confirm it, and only you add it to the Manual of Me.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, BookOpen, Check, ChevronRight, Quote, ScanSearch, X } from "lucide-react";
import { useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Spinner, cn } from "@/components/ui.tsx";
import { type Hypothesis, type InsightEvidence, type PictureResponse, api } from "@/lib/api.ts";
import { relative } from "@/lib/format.ts";

const WEEKDAY: Record<string, string> = { mon: "Mondays", tue: "Tuesdays", wed: "Wednesdays", thu: "Thursdays", fri: "Fridays", sat: "Saturdays", sun: "Sundays" };

/** A short chip label for an evidence id (the full text is in the tooltip). */
function evidenceLabel(e: InsightEvidence): string {
  if (e.kind === "quote") return "Your words";
  if (e.id.startsWith("day-")) return WEEKDAY[e.id.slice(4)] ?? "Weekday";
  if (e.id.startsWith("week-")) {
    const d = new Date(`${e.id.slice(5)}T12:00:00Z`);
    return Number.isNaN(d.getTime()) ? "A week" : `Week of ${d.toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" })}`;
  }
  if (e.id.startsWith("nudge-")) return `${e.id.slice(6).replace(/_/g, " ")} nudges`;
  return ({ "drift-hours": "When drift happens", promises: "Promises kept", "msg-times": "When you message", "reply-speed": "Reply speed" } as Record<string, string>)[e.id] ?? e.id;
}

function EvidenceChips({ items, fallback }: { items: InsightEvidence[] | null; fallback: string | null }) {
  if (!items?.length) return fallback ? <p className="mt-1.5 text-xs text-muted-foreground">Evidence: {fallback}</p> : null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Evidence">
      {items.map((e) => (
        <Tooltip key={e.id}>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="inline-flex h-6 max-w-64 items-center gap-1 rounded-md border bg-muted/40 px-2 text-[11.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              {e.kind === "quote" ? <Quote className="size-3 shrink-0" /> : <BarChart3 className="size-3 shrink-0" />}
              <span className="truncate">{evidenceLabel(e)}</span>
            </button>
          </TooltipTrigger>
          <TooltipContent className="max-w-80 text-xs leading-relaxed">{e.kind === "quote" ? `“${e.text}”` : e.text}</TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
}

function usePictureAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; action: "confirm" | "reject" | "manual" }) =>
      v.action === "manual" ? api.post(`/api/picture/${v.id}/manual`) : api.post(`/api/memory/${v.id}/decide`, { decision: v.action }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["picture"] });
      void qc.invalidateQueries({ queryKey: ["memory"] });
    },
  });
}

function HypothesisRow({ h }: { h: Hypothesis }) {
  const act = usePictureAction();
  const busy = (a: string) => act.isPending && act.variables?.id === h.id && act.variables.action === a;
  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{h.text}</p>
          <EvidenceChips items={h.evidenceItems} fallback={h.evidence} />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {h.status === "proposed" && (
            <>
              <Button size="sm" variant="primary" loading={busy("confirm")} onClick={() => act.mutate({ id: h.id, action: "confirm" })}>
                <Check className="size-3.5" /> That's me
              </Button>
              <Button size="sm" variant="ghost" loading={busy("reject")} onClick={() => act.mutate({ id: h.id, action: "reject" })}>
                <X className="size-3.5" /> Not really
              </Button>
            </>
          )}
          {h.inManual ? (
            <Badge tone="good">
              <BookOpen /> In your Manual
            </Badge>
          ) : (
            <Button size="sm" variant={h.status === "proposed" ? "ghost" : "outline"} loading={busy("manual")} onClick={() => act.mutate({ id: h.id, action: "manual" })}>
              <BookOpen className="size-3.5" /> Add to Manual of Me
            </Button>
          )}
        </div>
      </div>
      <ErrorNote error={act.error} />
    </li>
  );
}

function Past({ items }: { items: Hypothesis[] }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return (
    <div className="mt-4 border-t pt-3">
      <button type="button" className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
        Not you, or retired ({items.length})
      </button>
      {open && (
        <ul className="mt-2 space-y-1.5">
          {items.map((h) => (
            <li key={h.id} className="text-[13px] text-muted-foreground">
              <span className="line-through decoration-muted-foreground/50">{h.text}</span>
              <span className="text-xs"> · {h.status === "rejected" ? "you said not really; won't be suggested again" : "retired"} · {relative(h.createdAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Picture of you: hypotheses to confirm, the confirmed picture, and what you turned down. */
export function PictureOfYou() {
  const q = useQuery({ queryKey: ["picture"], queryFn: () => api.get<PictureResponse>("/api/picture") });
  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorNote error={q.error} />;
  const d = q.data!;
  return (
    <Card>
      <CardTitle
        icon={<ScanSearch />}
        action={d.proposed.length ? <Badge tone="accent">{d.proposed.length} to review</Badge> : undefined}
        description="Each week Steward suggests a few patterns from your numbers and your own words. Only the ones you confirm count."
      >
        Picture of you
      </CardTitle>
      {d.proposed.length > 0 && (
        <>
          <p className="label mb-2">Is this you?</p>
          <ul className="mb-4 divide-y divide-border/60">
            {d.proposed.map((h) => (
              <HypothesisRow key={h.id} h={h} />
            ))}
          </ul>
        </>
      )}
      {d.confirmed.length > 0 ? (
        <>
          <p className="label mb-2">Confirmed</p>
          <ul className="divide-y divide-border/60">
            {d.confirmed.map((h) => (
              <HypothesisRow key={h.id} h={h} />
            ))}
          </ul>
        </>
      ) : (
        !d.proposed.length && <Empty icon={<ScanSearch />}>Nothing yet. After a week or two of plans, tasks and chats, Steward will suggest a few patterns for you to confirm.</Empty>
      )}
      <Past items={d.past} />
    </Card>
  );
}
