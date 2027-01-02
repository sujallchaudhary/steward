/**
 * What a chat turn shows while it works, built from AI Elements: the thinking summary (Reasoning,
 * collapses when the answer starts), the steps (ChainOfThought: "Checking your tasks ✓ 0.4 s"), then
 * the reply as it streams. Finished replies keep their steps folded underneath. Display only: the
 * thinking is never stored; the stored reply replaces this bubble when the turn ends.
 */
import { AlertCircle, Check, CircleSlash, Loader2, Wrench, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { ChainOfThought, ChainOfThoughtContent, ChainOfThoughtHeader, ChainOfThoughtStep } from "@/components/ai-elements/chain-of-thought";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { toChatMarkdown } from "../lib/chat-text.ts";
import { type LiveTurn, formatMs, stepsSummary, turnHeadline } from "../lib/turns.ts";

const icon = (Base: LucideIcon, extra: string) =>
  ((p: ComponentProps<LucideIcon>) => <Base {...p} className={cn(p.className, extra)} />) as unknown as LucideIcon;
const RunningIcon = icon(Loader2, "animate-spin text-brand");
const OkIcon = icon(Check, "text-success");
const FailedIcon = icon(X, "text-danger");

export interface StepLike {
  id?: string;
  label: string;
  status?: "running" | "ok" | "error";
  ok?: boolean;
  ms?: number;
}

/** The step list: open while the turn runs, folded under a finished reply. */
export function TurnSteps({ steps, open, headline }: { steps: StepLike[]; open?: boolean; headline?: string }) {
  if (!steps.length) return null;
  return (
    <ChainOfThought defaultOpen={open} className="max-w-none space-y-0">
      <ChainOfThoughtHeader icon={Wrench} className="w-auto text-xs">
        {headline ?? stepsSummary(steps)}
      </ChainOfThoughtHeader>
      <ChainOfThoughtContent className="mt-2 space-y-2">
        {steps.map((s, i) => {
          const status = s.status ?? (s.ok === false ? "error" : "ok");
          return (
            <ChainOfThoughtStep
              key={s.id ?? i}
              icon={status === "running" ? RunningIcon : status === "ok" ? OkIcon : FailedIcon}
              status={status === "running" ? "active" : "complete"}
              className="text-xs"
              label={
                <span className="flex items-baseline gap-2">
                  <span className={cn(status === "running" && "text-foreground")}>{status === "running" ? `${s.label}…` : s.label}</span>
                  {s.ms !== undefined && status !== "running" && <span className="tabular font-mono text-[10px] text-muted-foreground">{formatMs(s.ms)}</span>}
                  {status === "error" && <span className="text-[10px] text-danger">didn't finish</span>}
                </span>
              }
            />
          );
        })}
      </ChainOfThoughtContent>
    </ChainOfThought>
  );
}

/** The running step's label, else how many steps so far. */
function stepsHeadline(steps: LiveTurn["steps"]): string {
  const running = [...steps].reverse().find((s) => s.status === "running");
  return running ? `${running.label}…` : stepsSummary(steps);
}

/** The assistant bubble for a running (or just-finished) turn on the chat page. */
export function LiveTurnBubble({ turn, slow, onStop, onDismiss }: { turn: LiveTurn; slow: boolean; onStop: () => void; onDismiss: () => void }) {
  const running = turn.status === "running";
  return (
    <Message from="assistant" aria-live="polite" aria-busy={running}>
      <MessageContent className="w-full gap-3 leading-relaxed">
        {turn.thinking && (
          <Reasoning isStreaming={running && !turn.text} defaultOpen className="mb-0">
            <ReasoningTrigger className="text-xs" />
            <ReasoningContent className="mt-2 border-l-2 pl-3 text-xs leading-relaxed">{turn.thinking}</ReasoningContent>
          </Reasoning>
        )}
        <TurnSteps steps={turn.steps} open headline={running ? stepsHeadline(turn.steps) : undefined} />
        {turn.text ? (
          <MessageResponse>{toChatMarkdown(turn.text)}</MessageResponse>
        ) : running && !turn.steps.length && !turn.thinking ? (
          <Shimmer className="text-sm">{turnHeadline(turn)}</Shimmer>
        ) : null}
        {turn.status === "stopped" && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CircleSlash className="size-3.5" /> Stopped. Anything already done stays done.
          </p>
        )}
        {turn.status === "error" && (
          <div role="alert" className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-foreground">
            <AlertCircle className="mt-px size-3.5 shrink-0 text-danger" />
            <span className="min-w-0 flex-1">{turn.error ?? "Something went wrong."}</span>
            <Button variant="ghost" size="sm" className="-my-1 h-6 px-2 text-xs" onClick={onDismiss}>
              Dismiss
            </Button>
          </div>
        )}
        {running && slow && <p className="text-xs text-muted-foreground">No news for a while. Steward may still be working; the reply will appear here when it's ready.</p>}
      </MessageContent>
      {running && (
        <div className="-mt-1 flex h-6 items-center gap-2 text-muted-foreground">
          <Loader2 className="size-3 animate-spin" />
          <span className="text-[11px]">{turnHeadline(turn)}</span>
          <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={onStop}>
            Stop
          </Button>
        </div>
      )}
    </Message>
  );
}
