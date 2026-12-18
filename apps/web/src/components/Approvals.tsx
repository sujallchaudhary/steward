import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { type Approval, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Badge, Button, ErrorNote, type Tone, cn } from "./ui.tsx";

const STATUS_TONE: Record<Approval["status"], Tone> = {
  pending: "warn",
  executing: "info",
  executed: "good",
  failed: "bad",
  uncertain: "bad",
  declined: "neutral",
  expired: "neutral",
};
const STATUS_LABEL: Record<Approval["status"], string> = {
  pending: "Pending",
  executing: "Running",
  executed: "Done",
  failed: "Failed",
  uncertain: "Uncertain",
  declined: "Declined",
  expired: "Expired",
};

/** Actions outside Steward (e.g. writing to your calendar) wait here for one tap. */
export function PendingApprovals({ showRecent = false }: { showRecent?: boolean }) {
  const qc = useQueryClient();
  const { data = [] } = useQuery({ queryKey: ["approvals"], queryFn: () => api.get<Approval[]>("/api/approvals") });
  const decide = useMutation({
    mutationFn: (v: { id: string; decision: "approve" | "decline" }) => api.post<Approval>(`/api/approvals/${v.id}`, { decision: v.decision }),
    onSuccess: () => qc.invalidateQueries(),
  });
  const pending = data.filter((a) => a.status === "pending");
  const recent = showRecent ? data.filter((a) => a.status !== "pending").slice(0, 5) : [];
  if (!pending.length && !recent.length) return null;
  const busy = (id: string, decision: "approve" | "decline") => decide.isPending && decide.variables?.id === id && decide.variables.decision === decision;
  return (
    <section className={cn("overflow-hidden rounded-lg border bg-card text-card-foreground shadow-xs", pending.length > 0 && "border-warning/35")}>
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md border bg-muted/50 text-muted-foreground">
            <ShieldCheck className="size-3.5" />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold tracking-tight">{pending.length ? "Needs your approval" : "Approvals"}</h2>
            <p className="text-xs text-muted-foreground">Steward acts outside the app only after you approve.</p>
          </div>
        </div>
        {pending.length > 0 && <Badge tone="warn">{pending.length} pending</Badge>}
      </div>
      {pending.length > 0 && (
        <ul className="divide-y divide-border/60 border-t">
          {pending.map((a) => (
            <li key={a.id} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start">
              <div className="min-w-0 flex-1">
                <p className="text-sm whitespace-pre-wrap">{a.summary}</p>
                <p className="mt-1 flex flex-wrap gap-x-1.5 text-xs text-muted-foreground">
                  <span className="font-mono">{a.kind}</span>
                  <span aria-hidden>·</span>
                  <span>requested {relative(a.createdAt)}</span>
                  <span aria-hidden>·</span>
                  <span>expires {relative(a.expiresAt)}</span>
                </p>
              </div>
              <div className="flex shrink-0 gap-2 sm:flex-row-reverse">
                <Button size="sm" variant="primary" onClick={() => decide.mutate({ id: a.id, decision: "approve" })} loading={busy(a.id, "approve")} disabled={decide.isPending}>
                  Approve
                </Button>
                <Button size="sm" variant="ghost" onClick={() => decide.mutate({ id: a.id, decision: "decline" })} loading={busy(a.id, "decline")} disabled={decide.isPending}>
                  Decline
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {recent.length > 0 && (
        <div className="border-t bg-muted/30 px-4 py-2.5">
          <p className="label mb-1">Recent</p>
          <ul className="divide-y divide-border/60">
            {recent.map((a) => (
              <li key={a.id} className="flex items-start gap-3 py-1.5 text-xs">
                <Badge tone={STATUS_TONE[a.status]} className="w-[76px] justify-center">
                  {STATUS_LABEL[a.status]}
                </Badge>
                <span className="min-w-0 flex-1 truncate pt-0.5 text-muted-foreground">{a.result ?? a.summary.split("\n")[0]}</span>
                <span className="tabular shrink-0 pt-0.5 font-mono text-[11px] text-muted-foreground">{relative(a.createdAt)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {decide.error && (
        <div className="border-t px-4 py-3">
          <ErrorNote error={decide.error} />
        </div>
      )}
    </section>
  );
}
