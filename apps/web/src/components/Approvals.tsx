import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { type Approval, api } from "../lib/api.ts";
import { Badge, Button, Card, CardTitle, ErrorNote } from "./ui.tsx";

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
  return (
    <Card className="ring-amber-300 dark:ring-amber-800">
      <CardTitle icon={<ShieldCheck className="size-4 text-amber-600" />}>Needs your OK</CardTitle>
      <ul className="space-y-3">
        {pending.map((a) => (
          <li key={a.id} className="rounded-xl bg-amber-50 p-3 text-sm dark:bg-amber-950/40">
            <p className="whitespace-pre-wrap">{a.summary}</p>
            <div className="mt-2 flex gap-2">
              <Button size="sm" variant="primary" onClick={() => decide.mutate({ id: a.id, decision: "approve" })} loading={decide.isPending}>
                Approve
              </Button>
              <Button size="sm" variant="ghost" onClick={() => decide.mutate({ id: a.id, decision: "decline" })}>
                Decline
              </Button>
            </div>
          </li>
        ))}
        {recent.map((a) => (
          <li key={a.id} className="flex items-start gap-2 text-xs text-stone-500">
            <Badge tone={a.status === "executed" ? "good" : a.status === "failed" || a.status === "uncertain" ? "bad" : "neutral"}>{a.status}</Badge>
            <span className="flex-1">{a.result ?? a.summary.split("\n")[0]}</span>
          </li>
        ))}
      </ul>
      <ErrorNote error={decide.error} />
    </Card>
  );
}
