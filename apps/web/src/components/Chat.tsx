import { useMutation, useQueryClient } from "@tanstack/react-query";
import { SendHorizonal, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { Button, Card, CardTitle, cn } from "./ui.tsx";

interface Line {
  role: "user" | "assistant";
  text: string;
}

/** Talk to Steward from the dashboard (same agent and memory as Telegram). */
export function Chat({ className }: { className?: string }) {
  const [lines, setLines] = useState<Line[]>([]);
  const [text, setText] = useState("");
  const qc = useQueryClient();
  const end = useRef<HTMLDivElement>(null);
  const send = useMutation({
    mutationFn: (t: string) => api.post<{ reply: string }>("/api/chat", { text: t }),
    onSuccess: (r) => {
      setLines((l) => [...l, { role: "assistant", text: r.reply }]);
      void qc.invalidateQueries(); // the agent may have changed tasks, plans, notes…
    },
    onError: (e) => setLines((l) => [...l, { role: "assistant", text: `⚠️ ${e.message}` }]),
  });
  useEffect(() => end.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }), [lines, send.isPending]);

  const submit = () => {
    const t = text.trim();
    if (!t || send.isPending) return;
    setLines((l) => [...l, { role: "user", text: t }]);
    setText("");
    send.mutate(t);
  };

  return (
    <Card className={cn("flex flex-col", className)}>
      <CardTitle icon={<Sparkles className="size-4 text-accent" />}>Ask Steward</CardTitle>
      <div className="min-h-32 flex-1 space-y-3 overflow-y-auto pr-1 text-sm">
        {lines.length === 0 && (
          <p className="text-stone-500 dark:text-stone-400">
            Same assistant as in Telegram. Try “I lost the morning, replan my day”, “I'm free for 40 minutes, low energy” or “what was that AI tutor idea?”
          </p>
        )}
        {lines.map((l, i) => (
          <div key={i} className={cn("flex", l.role === "user" ? "justify-end" : "justify-start")}>
            <div
              className={cn(
                "max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2",
                l.role === "user" ? "bg-ink text-white dark:bg-stone-100 dark:text-stone-900" : "bg-stone-100 dark:bg-stone-800",
              )}
            >
              {l.text}
            </div>
          </div>
        ))}
        {send.isPending && <div className="text-xs text-stone-400">Steward is thinking…</div>}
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
          className="h-10 flex-1 rounded-xl bg-stone-100 px-3.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent dark:bg-stone-800"
        />
        <Button variant="primary" type="submit" disabled={!text.trim()} loading={send.isPending} aria-label="Send">
          <SendHorizonal className="size-4" />
        </Button>
      </form>
    </Card>
  );
}
