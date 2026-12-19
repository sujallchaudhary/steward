import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { type ChatModelView, type EvalResult, api } from "../lib/api.ts";
import { EnvLock, SaveHint, SettingsCard } from "./ConfigForm.tsx";
import { Badge, Button, ErrorNote, cn } from "./ui.tsx";

const pct = (r: EvalResult) => Math.round((r.passed / r.total) * 100);

/** Eval pass rate: a short meter plus "47/50" (Steward's own test suite), or "Not measured". */
export function EvalScore({ r, className }: { r: EvalResult | null | undefined; className?: string }) {
  if (!r) return <span className={cn("text-xs text-muted-foreground", className)}>Not measured</span>;
  const p = pct(r);
  return (
    <span className={cn("inline-flex items-center gap-2 text-xs", className)} title={`Steward evals: ${r.passed} of ${r.total} cases passed${r.at ? `, ${r.at.slice(0, 10)}` : ""}`}>
      <span className="relative h-1 w-10 overflow-hidden rounded-full bg-muted" aria-hidden>
        <span className={cn("absolute inset-y-0 left-0 rounded-full", p >= 90 ? "bg-success" : p >= 75 ? "bg-warning" : "bg-danger")} style={{ width: `${p}%` }} />
      </span>
      <span className="tabular font-medium text-foreground">{p}%</span>
      <span className="tabular text-muted-foreground">
        {r.passed}/{r.total}
      </span>
    </span>
  );
}

/**
 * Chat options that aren't the model itself: the experimental deferred-tools toggle (Claude API only).
 * The chat model is chosen on the Models page (components/models/*).
 */
export function ChatOptions() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["chat-model"], queryFn: () => api.get<ChatModelView>("/api/config/chat-model"), retry: false });
  const [defer, setDefer] = useState(false);
  useEffect(() => {
    if (data) setDefer(data.deferTools);
  }, [data]);
  const save = useMutation({
    mutationFn: (on: boolean) => api.put("/api/config/chat", { values: { deferTools: on ? "on" : "off" } }),
    onSuccess: () => qc.invalidateQueries(),
  });
  if (!data) return null;
  const pending = !data.deferLocked && defer !== data.deferTools;
  const enabled = data.deferAvailable && !data.deferLocked;
  const current = data.tiers.find((t) => t.model === data.model);

  return (
    <SettingsCard
      title="Chat options"
      description="How chat loads Steward's tools."
      footer={
        <>
          <SaveHint saved={save.isSuccess && !pending} savedText="Saved. Applies from the next message.">
            {data.deferAvailable ? "Compare pass rate and cost per message on Usage before keeping it." : "Off: your chat model isn't on the Claude API."}
          </SaveHint>
          <Button size="sm" variant="primary" disabled={!pending} loading={save.isPending} onClick={() => save.mutate(defer)}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor="chat-defer-tools" className="text-[13px]">
              Load rarely used tools on demand
            </Label>
            <Badge tone="info">Experimental</Badge>
            {data.deferLocked && <EnvLock name={data.env.deferTools} />}
          </div>
          <p className="mt-1.5 max-w-xl text-xs leading-relaxed text-muted-foreground">
            Steward has about 60 tools, and every message normally sends all of their descriptions (about 10k tokens). With this on, about
            25 everyday tools stay loaded and Claude looks up the rest only when a request needs one, which cuts the cost of each message.
            Experimental because a looked-up tool can be missed: keep it only if{" "}
            <code className="rounded border bg-muted px-1 py-px font-mono text-[11px]">npm run eval -- --defer-tools</code> holds the pass rate.
            {!data.deferAvailable && (
              <span className="mt-1.5 block text-foreground">
                {data.provider === "none"
                  ? "Available once your chat model runs on an Anthropic (Claude API) connection."
                  : "Available only when your chat model runs on an Anthropic (Claude API) connection: this lookup is a Claude API feature that other providers (and Bedrock, for now) don't offer."}
              </span>
            )}
          </p>
          {data.deferAvailable && current && (
            <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              With deferred tools <EvalScore r={current.evalDeferred} />
            </p>
          )}
        </div>
        <Switch id="chat-defer-tools" checked={defer} disabled={!enabled} onCheckedChange={setDefer} className="mt-0.5" />
      </div>
      {save.error ? (
        <div className="mt-3">
          <ErrorNote error={save.error} />
        </div>
      ) : null}
    </SettingsCard>
  );
}
