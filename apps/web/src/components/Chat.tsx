import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, BellRing, MessageSquare, ThumbsDown, ThumbsUp } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { Button as UIButton } from "@/components/ui/button";
import { Input as UIInput } from "@/components/ui/input";
import { Spinner as UISpinner } from "@/components/ui/spinner";
import { Textarea as UITextarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type ChatMessage, type Feedback, api } from "../lib/api.ts";
import { turnHeadline, useChatTurn, usePendingSend } from "../lib/turns.ts";
import { Card, ErrorNote, Monogram, cn } from "./ui.tsx";
import { PlanUsageLine } from "./models/ChatGpt.tsx";
import { ImageAttachButton, ImageThumbnails, filesToPayload, imagesFromClipboard, useImageAttachments } from "./ImageAttach.tsx";

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** "Today", "Yesterday", or "Mon 18 Nov" for the day dividers. */
function dayLabel(iso: string) {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

const SUGGESTIONS = ["I lost the morning, replan my day", "I'm free for 40 minutes, low energy", "What was that AI tutor idea?"];

/** 👍/👎 on one of Steward's replies (stored on the turn's trace); 👎 asks for an optional note. */
export function FeedbackBar({ m }: { m: ChatMessage & { traceId: string } }) {
  const qc = useQueryClient();
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState(m.feedbackNote ?? "");
  const rate = useMutation({
    mutationFn: (b: { feedback: Feedback | null; note?: string | null }) => api.post(`/api/traces/${m.traceId}/feedback`, b),
    onSettled: () => qc.invalidateQueries({ queryKey: ["messages"] }),
  });
  const current = rate.isPending ? (rate.variables?.feedback ?? null) : (m.feedback ?? null);
  const toggle = (f: Feedback) => {
    const next = current === f ? null : f;
    rate.mutate({ feedback: next, note: next === "down" ? note || null : null });
    setNoting(next === "down");
  };
  const btn = (f: Feedback, Icon: typeof ThumbsUp, label: string) => (
    <Tooltip>
      <TooltipTrigger asChild>
        <UIButton
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={() => toggle(f)}
          aria-pressed={current === f}
          aria-label={label}
          className={cn("text-muted-foreground hover:text-foreground", current === f && "bg-accent text-foreground")}
        >
          <Icon className="size-3.5" />
        </UIButton>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
  return (
    <div className="mt-1">
      <div
        className={cn(
          "flex items-center gap-0.5 transition-opacity",
          !current && !noting && "opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100",
        )}
      >
        {btn("up", ThumbsUp, "Good reply")}
        {btn("down", ThumbsDown, "Bad reply")}
        {current === "down" && !noting && m.feedbackNote && <span className="ml-1.5 truncate text-xs text-muted-foreground">“{m.feedbackNote}”</span>}
      </div>
      {noting && current === "down" && (
        <form
          className="mt-1.5 flex max-w-sm items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            rate.mutate({ feedback: "down", note: note.trim() || null });
            setNoting(false);
          }}
        >
          <UIInput
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={1000}
            autoFocus
            placeholder="What was wrong? (optional)"
            aria-label="What was wrong with this reply"
            className="h-7 flex-1 px-2 text-xs md:text-xs"
          />
          <UIButton size="xs" type="submit" className="h-7 px-2.5">
            Save
          </UIButton>
        </form>
      )}
    </div>
  );
}

/** One of Steward's turns: bubble-less, with an avatar, name and time; proactive ones get a rail. */
function AssistantRow({ m }: { m: ChatMessage }) {
  const proactive = m.source === "proactive";
  return (
    <div className="group flex gap-2.5">
      <Monogram className="mt-px size-5" />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-baseline gap-x-2 leading-5">
          <span className="text-[13px] font-medium text-foreground">Steward</span>
          {proactive && (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <BellRing className="size-3 translate-y-px" />
              Reached out
            </span>
          )}
          <span className="tabular font-mono text-[11px] text-muted-foreground">{time(m.createdAt)}</span>
        </p>
        <div className={cn("mt-0.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground", proactive && "mt-1.5 border-l-2 border-brand/50 pl-3")}>{m.content}</div>
        {m.traceId && <FeedbackBar m={{ ...m, traceId: m.traceId }} />}
      </div>
    </div>
  );
}

function UserRow({ content, at, pending }: { content: string; at?: string; pending?: boolean }) {
  return (
    <div className="flex flex-col items-end">
      <div className={cn("max-w-[85%] whitespace-pre-wrap break-words rounded-lg rounded-br-sm bg-primary px-3 py-2 text-sm leading-relaxed text-primary-foreground", pending && "opacity-60")}>
        {content}
      </div>
      <span className="tabular mt-1 font-mono text-[11px] text-muted-foreground">{pending ? "Sending…" : at && time(at)}</span>
    </div>
  );
}

/** The whole conversation with Steward: Telegram and dashboard turns, plus what it sent on its own. */
export function Chat({ className }: { className?: string }) {
  const qc = useQueryClient();
  const { data: history = [] } = useQuery({ queryKey: ["messages"], queryFn: () => api.get<ChatMessage[]>("/api/messages?limit=60") });
  const [text, setText] = useState("");
  const end = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const att = useImageAttachments();
  // The turn runs on the server (lib/turns.ts); this card shows where it is and its reply as it streams.
  const chat = useChatTurn();
  const turn = chat.turn;
  const running = turn?.status === "running";
  // The sent message stays on screen until the stored copy shows up (lib/turns.ts).
  const sent = usePendingSend(history, turn);
  const pendingText = sent.pending ? (sent.pending.photos ? `${sent.pending.text}${sent.pending.text ? " " : ""}[${sent.pending.photos} photo${sent.pending.photos > 1 ? "s" : ""}]` : sent.pending.text) : null;
  const send = useMutation({
    mutationFn: async ({ t, files }: { t: string; files: File[] }) => {
      const images = files.length ? await filesToPayload(files) : undefined;
      return chat.send({ text: t, ...(images && { images }) });
    },
    onError: () => sent.clear(),
    onSettled: async (r) => {
      await qc.invalidateQueries({ queryKey: ["messages"] });
      if (!r || !("turnId" in r)) sent.clear(); // instant replies (/help, /new) are already stored
    },
  });
  // Braces matter: newer browsers return a Promise from scrollIntoView, and React would call it as the cleanup.
  useEffect(() => {
    end.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [history.length, pendingText, send.isPending, turn?.text.length, turn?.steps.length]);

  const submit = () => {
    const t = text.trim();
    const files = att.files;
    if ((!t && !files.length) || send.isPending || running) return;
    sent.begin(t, files.length);
    setText("");
    att.clear();
    send.mutate({ t, files });
  };

  return (
    <Card className={cn("flex flex-col gap-0 overflow-hidden p-0", className)}>
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b px-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight">
          <Monogram className="size-5" />
          Steward
        </h2>
        <span className="truncate text-xs text-muted-foreground">Same thread as Telegram</span>
      </div>

      <div className="min-h-32 flex-1 overflow-y-auto px-4 py-4" aria-live="polite">
        {history.length === 0 && !pendingText ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <span className="flex size-9 items-center justify-center rounded-md border bg-muted/50 text-muted-foreground">
              <MessageSquare className="size-4" />
            </span>
            <p className="max-w-64 text-[13px] text-muted-foreground">The same conversation as Telegram. Ask Steward to replan, find time, or recall something.</p>
            <div className="flex flex-col items-center gap-1.5">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => {
                    setText(s);
                    field.current?.focus();
                  }}
                  className="rounded-md border bg-background px-2.5 py-1 text-xs text-muted-foreground shadow-xs transition-colors hover:bg-muted hover:text-foreground"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {history.map((m, i) => {
              const day = dayLabel(m.createdAt);
              const newDay = i === 0 || dayLabel(history[i - 1]!.createdAt) !== day;
              return (
                <Fragment key={m.id}>
                  {newDay && (
                    <div className="flex items-center gap-3 py-1" role="separator" aria-label={day}>
                      <span className="h-px flex-1 bg-border" />
                      <span className="text-[11px] font-medium text-muted-foreground">{day}</span>
                      <span className="h-px flex-1 bg-border" />
                    </div>
                  )}
                  {m.role === "user" ? <UserRow content={m.content} at={m.createdAt} /> : <AssistantRow m={m} />}
                </Fragment>
              );
            })}
            {pendingText && <UserRow content={pendingText} pending />}
            {(send.isPending || running) && (
              <div className="flex gap-2.5">
                <Monogram className="mt-px size-5" />
                <div className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <UISpinner className="size-3.5" />
                    {turn ? turnHeadline(turn) : "Sending…"}
                    {running && (
                      <button type="button" onClick={chat.stop} className="ml-1 rounded px-1 text-[11px] underline-offset-2 hover:text-foreground hover:underline">
                        Stop
                      </button>
                    )}
                  </span>
                  {turn?.text && <div className="mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">{turn.text}</div>}
                  {running && chat.slow && <p className="mt-1 text-xs text-muted-foreground">No news for a while; the reply will show here when it's ready.</p>}
                </div>
              </div>
            )}
            {turn?.status === "error" && <ErrorNote error={new Error(turn.error ?? "Something went wrong.")} />}
            {send.isError && <ErrorNote error={send.error} />}
          </div>
        )}
        <div ref={end} />
      </div>

      <form
        className="shrink-0 border-t bg-card p-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <PlanUsageLine />
        {att.files.length > 0 && <ImageThumbnails files={att.files} onRemove={att.remove} className="mb-2" />}
        {att.error && <p className="mb-2 text-xs text-danger">{att.error}</p>}
        <div className="flex items-end gap-2 rounded-lg border border-input bg-background py-1.5 pr-1.5 pl-1.5 shadow-xs transition-[color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 dark:bg-input/30">
          <ImageAttachButton onFiles={att.add} count={att.files.length} disabled={send.isPending || running} />
          <UITextarea
            ref={field}
            onPaste={(e) => {
              const files = imagesFromClipboard(e.clipboardData);
              if (files.length) att.add(files);
            }}
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder="Message Steward…"
            aria-label="Message Steward"
            className="max-h-32 min-h-0 resize-none rounded-none border-0 bg-transparent px-0 py-1 shadow-none focus-visible:ring-0 dark:bg-transparent"
          />
          <UIButton type="submit" size="icon-sm" className="size-7 shrink-0" disabled={(!text.trim() && !att.files.length) || send.isPending || running} aria-label="Send">
            {send.isPending || running ? <UISpinner className="size-3.5" /> : <ArrowUp className="size-4" />}
          </UIButton>
        </div>
      </form>
    </Card>
  );
}
