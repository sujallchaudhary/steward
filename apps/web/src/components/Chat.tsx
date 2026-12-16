import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing, SendHorizonal, ThumbsDown, ThumbsUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type ChatMessage, type Feedback, api } from "../lib/api.ts";
import { Button, Card, CardTitle, Monogram, cn } from "./ui.tsx";

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** 👍/👎 on one of Steward's replies (stored on the turn's trace); 👎 asks for an optional note. */
function FeedbackBar({ m }: { m: ChatMessage & { traceId: string } }) {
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
    <button
      type="button"
      onClick={() => toggle(f)}
      aria-pressed={current === f}
      aria-label={label}
      title={label}
      className={cn(
        "rounded-md p-1 transition hover:bg-stone-200/70 dark:hover:bg-white/10",
        current === f ? (f === "up" ? "text-emerald-700 dark:text-emerald-400" : "text-red-600 dark:text-red-400") : "text-stone-400",
      )}
    >
      <Icon className="size-3.5" />
    </button>
  );
  return (
    <div className="mt-1 ml-7">
      <div className="flex items-center gap-0.5">
        {btn("up", ThumbsUp, "Good reply")}
        {btn("down", ThumbsDown, "Bad reply")}
        {current === "down" && !noting && m.feedbackNote && <span className="ml-1 truncate text-[11px] text-stone-400">“{m.feedbackNote}”</span>}
      </div>
      {noting && current === "down" && (
        <form
          className="mt-1 flex max-w-[85%] gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            rate.mutate({ feedback: "down", note: note.trim() || null });
            setNoting(false);
          }}
        >
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={1000}
            placeholder="What was wrong? (optional)"
            aria-label="What was wrong with this reply"
            className="h-7 flex-1 rounded-md bg-stone-100 px-2 text-xs ring-1 ring-inset ring-transparent placeholder:text-stone-400 focus:outline-none focus:ring-accent/70 dark:bg-stone-800"
          />
          <Button size="sm" type="submit">Save</Button>
        </form>
      )}
    </div>
  );
}

/** The whole conversation with Steward: Telegram and dashboard turns, plus what it sent on its own. */
export function Chat({ className }: { className?: string }) {
  const qc = useQueryClient();
  const { data: history = [] } = useQuery({ queryKey: ["messages"], queryFn: () => api.get<ChatMessage[]>("/api/messages?limit=60") });
  const [pendingText, setPendingText] = useState<string | null>(null);
  const [text, setText] = useState("");
  const end = useRef<HTMLDivElement>(null);
  const send = useMutation({
    mutationFn: (t: string) => api.post<{ reply: string }>("/api/chat", { text: t }),
    onSettled: async () => {
      await qc.invalidateQueries(); // the agent may have changed tasks, plans, notes…
      setPendingText(null);
    },
  });
  // Braces matter: newer browsers return a Promise from scrollIntoView, and React would call it as the cleanup.
  useEffect(() => {
    end.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [history.length, pendingText, send.isPending]);

  const submit = () => {
    const t = text.trim();
    if (!t || send.isPending) return;
    setPendingText(t);
    setText("");
    send.mutate(t);
  };

  return (
    <Card className={cn("flex flex-col", className)}>
      <CardTitle icon={<Monogram className="size-5 rounded-md" />}>Steward</CardTitle>
      <div className="min-h-32 flex-1 space-y-2.5 overflow-y-auto pr-1 text-sm">
        {history.length === 0 && !pendingText && (
          <p className="text-stone-500 dark:text-stone-400">
            The same conversation as Telegram. Try “I lost the morning, replan my day”, “I'm free for 40 minutes, low energy” or “what was that AI tutor idea?”
          </p>
        )}
        {history.map((m) => (
          <div key={m.id}>
            <div className={cn("flex items-end gap-2", m.role === "user" ? "justify-end" : "justify-start")}>
              {m.role !== "user" && <Monogram className="mb-4 size-5 rounded-md" />}
              <div
                className={cn(
                  "max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2 leading-relaxed",
                  m.role === "user"
                    ? "bg-ink text-white dark:bg-stone-100 dark:text-stone-900"
                    : m.source === "proactive"
                      ? "border-l-2 border-accent bg-accent-soft/60 dark:bg-amber-950/40"
                      : "bg-stone-100 ring-1 ring-inset ring-stone-200/60 dark:bg-stone-800 dark:ring-white/5",
                )}
              >
                {m.source === "proactive" && (
                  <span className="mb-0.5 flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide text-amber-800 dark:text-amber-300">
                    <BellRing className="size-3" /> Steward reached out
                  </span>
                )}
                {m.content}
                <span className={cn("mt-0.5 block text-[10px]", m.role === "user" ? "text-white/60 dark:text-stone-500" : "text-stone-400")}>{time(m.createdAt)}</span>
              </div>
            </div>
            {m.role === "assistant" && m.traceId && <FeedbackBar m={{ ...m, traceId: m.traceId }} />}
          </div>
        ))}
        {pendingText && (
          <div className="flex justify-end">
            <div className="max-w-[88%] whitespace-pre-wrap rounded-2xl bg-ink px-3.5 py-2 text-white opacity-70 dark:bg-stone-100 dark:text-stone-900">{pendingText}</div>
          </div>
        )}
        {send.isPending && (
          <div className="flex items-center gap-1.5 text-xs text-stone-400">
            <span className="flex gap-0.5">
              <span className="size-1.5 animate-bounce rounded-full bg-stone-400 [animation-delay:-0.3s]" />
              <span className="size-1.5 animate-bounce rounded-full bg-stone-400 [animation-delay:-0.15s]" />
              <span className="size-1.5 animate-bounce rounded-full bg-stone-400" />
            </span>
            Steward is working…
          </div>
        )}
        {send.isError && <p className="text-xs text-red-600">⚠️ {send.error.message}</p>}
        <div ref={end} />
      </div>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Message Steward…"
          className="h-10 flex-1 rounded-[10px] bg-stone-100 px-3.5 text-sm ring-1 ring-inset ring-transparent transition placeholder:text-stone-400 focus:bg-[var(--surface)] focus:outline-none focus:ring-accent/70 dark:bg-stone-800"
        />
        <Button variant="primary" type="submit" disabled={!text.trim()} loading={send.isPending} aria-label="Send">
          <SendHorizonal className="size-4" />
        </Button>
      </form>
    </Card>
  );
}
