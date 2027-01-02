/**
 * The full-page conversation, built on Vercel's open-source AI Elements (shadcn-style components in
 * components/ai-elements: Conversation, Message, PromptInput, Attachments, Suggestion, Shimmer).
 * It's the same single thread as Telegram and WhatsApp (GET /api/messages, POST /api/chat): replies
 * render as markdown, photos can be attached, pasted or dropped, and every reply can be rated.
 * A turn runs on the server (lib/turns.ts): while it works, the page shows the thinking summary,
 * the steps and the reply as it streams (components/ChatTurn.tsx); Stop cancels it.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, BellRing, Check, Copy, History, ImageIcon, MessageSquare, PanelLeft, Plus, SquarePen } from "lucide-react";
import { Button as UIButton } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Fragment, memo, useCallback, useState } from "react";
import { toast } from "sonner";
import { Attachment, AttachmentPreview, AttachmentRemove, Attachments } from "@/components/ai-elements/attachments";
import { Conversation, ConversationContent, ConversationEmptyState, ConversationScrollButton } from "@/components/ai-elements/conversation";
import { Message, MessageAction, MessageActions, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import {
  PromptInput,
  PromptInputActionAddAttachments,
  PromptInputActionMenu,
  PromptInputActionMenuContent,
  PromptInputActionMenuTrigger,
  PromptInputBody,
  PromptInputFooter,
  PromptInputHeader,
  type PromptInputMessage,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  usePromptInputAttachments,
} from "@/components/ai-elements/prompt-input";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Suggestion, Suggestions } from "@/components/ai-elements/suggestion";
import { FeedbackBar } from "../components/Chat.tsx";
import { LiveTurnBubble, TurnSteps } from "../components/ChatTurn.tsx";
import { TaskChips, TasksLine, useChatDraft } from "../components/ChatTasks.tsx";
import { PlanUsageLine } from "../components/models/ChatGpt.tsx";
import { ImageAttachError, filesToPayload } from "../components/ImageAttach.tsx";
import { ErrorNote, Monogram, cn } from "../components/ui.tsx";
import { type ChatMessage, type ChatSession, MAX_CHAT_IMAGES, api } from "../lib/api.ts";
import { toChatMarkdown } from "../lib/chat-text.ts";
import { useChatTurn, usePendingSend } from "../lib/turns.ts";

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function dayLabel(iso: string) {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

const SUGGESTIONS = [
  "What does my day look like?",
  "I lost the morning, replan my day",
  "Remind me at 5pm to call Mum",
  "Prep me for my next meeting",
  "I'm free for 40 minutes, low energy",
  "What should I learn next?",
];

/** `[photo] caption` + `[photo: description]` as stored by the server → a tidy note and the caption. */
function splitPhoto(content: string): { photo: string | null; text: string } {
  const m = content.match(/^\[(\d+ photos|photo)\]\s*([\s\S]*?)(?:\n\[photo: ([^\]\n]*)\])?\s*$/);
  if (!m) return { photo: null, text: content };
  return { photo: m[3] ? `${m[1] === "photo" ? "Photo" : m[1]}: ${m[3]}` : m[1] === "photo" ? "Photo" : m[1]!, text: (m[2] ?? "").trim() };
}

function CopyAction({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <MessageAction
      tooltip={copied ? "Copied" : "Copy"}
      size="icon-xs"
      className="text-muted-foreground hover:text-foreground"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </MessageAction>
  );
}

const ChatRow = memo(function ChatRow({ m }: { m: ChatMessage }) {
  const { photo, text } = splitPhoto(m.content);
  if (m.role === "user") {
    return (
      <Message from="user">
        <MessageContent>
          {photo && (
            <p className="flex items-center gap-1.5 text-xs opacity-80">
              <ImageIcon className="size-3.5" /> {photo}
            </p>
          )}
          {text && <p className="whitespace-pre-wrap">{text}</p>}
        </MessageContent>
        <span className="tabular pr-1 text-right font-mono text-[10px] text-muted-foreground">{time(m.createdAt)}</span>
      </Message>
    );
  }
  const proactive = m.source === "proactive";
  return (
    <Message from="assistant" className="group/msg">
      <MessageContent className={cn("leading-relaxed", proactive && "border-l-2 border-brand/50 pl-3")}>
        <MessageResponse>{toChatMarkdown(m.content)}</MessageResponse>
        {m.steps && m.steps.length > 0 && <TurnSteps steps={m.steps} />}
      </MessageContent>
      <div className="-mt-1 flex h-6 items-center gap-2 text-muted-foreground">
        <span className="tabular font-mono text-[10px]">{time(m.createdAt)}</span>
        {proactive && (
          <span className="inline-flex items-center gap-1 text-[10px] font-medium">
            <BellRing className="size-3" /> Reached out
          </span>
        )}
        <MessageActions className="gap-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
          <CopyAction text={m.content} />
          {m.traceId && <FeedbackBar m={m as ChatMessage & { traceId: string }} />}
        </MessageActions>
      </div>
    </Message>
  );
});

function AttachmentsInInput() {
  const attachments = usePromptInputAttachments();
  const remove = useCallback((id: string) => attachments.remove(id), [attachments]);
  if (!attachments.files.length) return null;
  return (
    <PromptInputHeader>
      <Attachments variant="inline">
        {attachments.files.map((f) => (
          <Attachment key={f.id} data={f} onRemove={() => remove(f.id)}>
            <AttachmentPreview />
            <AttachmentRemove />
          </Attachment>
        ))}
      </Attachments>
    </PromptInputHeader>
  );
}

/** Today / Yesterday / Previous 7 days / Older, by the chat's last message. */
function sessionGroup(s: ChatSession): string {
  if (s.current) return "Current";
  const t = s.lastAt ? new Date(s.lastAt) : null;
  if (!t) return "Older";
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const days = Math.floor((start.getTime() - new Date(t).setHours(0, 0, 0, 0)) / 86_400_000);
  return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days < 7 ? "Previous 7 days" : "Older";
}

function SessionList({
  sessions,
  viewing,
  onPick,
  onNew,
  creating,
}: {
  sessions: ChatSession[];
  viewing: number | null;
  onPick: (id: number | null) => void;
  onNew: () => void;
  creating: boolean;
}) {
  const groups: Array<[string, ChatSession[]]> = [];
  for (const s of sessions) {
    const g = sessionGroup(s);
    const last = groups[groups.length - 1];
    if (last && last[0] === g) last[1].push(s);
    else groups.push([g, [s]]);
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="p-3">
        <UIButton variant="outline" className="w-full justify-start gap-2" onClick={onNew} disabled={creating}>
          <SquarePen className="size-4" /> New chat
        </UIButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <nav className="space-y-4 px-3 pb-4" aria-label="Chats">
          {groups.map(([label, items]) => (
            <div key={label}>
              <p className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">{label}</p>
              <ul className="space-y-0.5">
                {items.map((s) => {
                  const active = s.current ? viewing === null : viewing === s.id;
                  return (
                    <li key={s.id}>
                      <button
                        type="button"
                        onClick={() => onPick(s.current ? null : s.id)}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "w-full rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent",
                          active ? "bg-accent font-medium text-foreground" : "text-muted-foreground",
                        )}
                      >
                        <span className="block truncate">{s.title ?? (s.current ? "New chat" : "Messages from Steward")}</span>
                        <span className="tabular block font-mono text-[10px] text-muted-foreground">
                          {s.messages} message{s.messages === 1 ? "" : "s"}
                          {s.lastAt && ` · ${new Date(s.lastAt).toLocaleDateString([], { day: "numeric", month: "short" })}`}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>
      </div>
    </div>
  );
}

/** The attachment parts (blob/data URLs from PromptInput) → Files our image helper can shrink and encode. */
async function partsToFiles(parts: PromptInputMessage["files"]): Promise<File[]> {
  return Promise.all(
    parts.map(async (p, i) => {
      const blob = await (await fetch(p.url)).blob();
      return new File([blob], p.filename ?? `image-${i + 1}`, { type: p.mediaType || blob.type });
    }),
  );
}

export function ChatPage() {
  const qc = useQueryClient();
  /** null = the current chat; a number = a past chat (read-only). */
  const [viewing, setViewing] = useState<number | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const {
    data: history = [],
    isLoading,
    error,
  } = useQuery({
    queryKey: ["messages", "page", viewing],
    queryFn: () => api.get<ChatMessage[]>(`/api/messages?limit=200${viewing === null ? "" : `&session=${viewing}`}`),
  });
  const { data: sessions = [] } = useQuery({ queryKey: ["chat-sessions"], queryFn: () => api.get<ChatSession[]>("/api/chat/sessions") });
  const viewingPast = viewing !== null;
  const pastTitle = viewingPast ? (sessions.find((s) => s.id === viewing)?.title ?? "Past chat") : null;
  const newChat = useMutation({
    mutationFn: () => api.post<{ started: boolean }>("/api/chat/sessions"),
    onSuccess: async (r) => {
      setViewing(null);
      setListOpen(false);
      await qc.invalidateQueries({ queryKey: ["messages"] });
      await qc.invalidateQueries({ queryKey: ["chat-sessions"] });
      if (!r.started) toast("This chat is already fresh.");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });
  const pick = (id: number | null) => {
    setViewing(id);
    setListOpen(false);
  };
  const [text, setText] = useState("");
  const chat = useChatTurn();
  const turn = chat.turn;
  const running = turn?.status === "running";
  // The sent message stays on screen until the stored copy shows up (lib/turns.ts).
  const sent = usePendingSend(viewing === null ? history : [], turn);
  const pending = sent.pending;
  useChatDraft(setText);

  const send = useMutation({
    mutationFn: async (m: { text: string; files: File[] }) => {
      const images = m.files.length ? await filesToPayload(m.files) : undefined;
      return chat.send({ text: m.text, ...(images && { images }) });
    },
    onError: (e) => {
      sent.clear();
      toast.error(e instanceof ImageAttachError || e instanceof Error ? e.message : String(e));
    },
    onSettled: async (r) => {
      // A started turn stores the message on the server; usePendingSend keeps it on screen until it's there.
      if (!r || !("turnId" in r)) {
        await qc.invalidateQueries();
        sent.clear();
      } else await qc.invalidateQueries({ queryKey: ["messages"] });
    },
  });

  const submit = async (msg: PromptInputMessage) => {
    const t = msg.text.trim();
    if ((!t && !msg.files.length) || send.isPending || running) return;
    const files = await partsToFiles(msg.files.filter((f) => f.mediaType?.startsWith("image/")));
    sent.begin(t, files.length);
    setText("");
    send.mutate({ text: t, files });
  };

  let lastDay = "";
  const status = send.isPending ? "submitted" : running ? "streaming" : undefined;

  return (
    <div className="flex min-h-0 flex-1">
      <aside className="hidden w-64 shrink-0 border-r bg-sidebar/40 lg:block">
        <SessionList sessions={sessions} viewing={viewing} onPick={pick} onNew={() => newChat.mutate()} creating={newChat.isPending} />
      </aside>
      <Sheet open={listOpen} onOpenChange={setListOpen}>
        <SheetContent side="left" className="w-72 p-0">
          <SheetHeader className="border-b">
            <SheetTitle className="text-sm">Chats</SheetTitle>
          </SheetHeader>
          <SessionList sessions={sessions} viewing={viewing} onPick={pick} onNew={() => newChat.mutate()} creating={newChat.isPending} />
        </SheetContent>
      </Sheet>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3 lg:hidden">
          <UIButton variant="ghost" size="icon-sm" onClick={() => setListOpen(true)} aria-label="Chats">
            <PanelLeft />
          </UIButton>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{pastTitle ?? "Current chat"}</span>
          <UIButton variant="ghost" size="icon-sm" onClick={() => newChat.mutate()} aria-label="New chat" disabled={newChat.isPending}>
            <SquarePen />
          </UIButton>
        </div>
        {viewingPast && (
          <div className="hidden h-11 shrink-0 items-center gap-2 border-b px-4 text-sm lg:flex">
            <History className="size-4 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-medium">{pastTitle}</span>
            <span className="text-xs text-muted-foreground">Past chat · read-only</span>
          </div>
        )}
        <Conversation className="min-h-0 flex-1" key={viewing ?? "current"}>
          <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-4 py-6 md:px-6">
            {error ? (
              <ErrorNote error={error} />
            ) : !isLoading && history.length === 0 && !pending && !turn ? (
              <ConversationEmptyState
                icon={<MessageSquare className="size-6" />}
                title="Talk to Steward"
                description="The same conversation as Telegram and WhatsApp. Plan your day, capture tasks and promises, set reminders, ask about anything you've saved, or send a photo."
              >
                <div className="flex flex-col items-center gap-4">
                  <Monogram className="size-10" />
                  <div className="space-y-1 text-center">
                    <h3 className="text-base font-semibold">Talk to Steward</h3>
                    <p className="max-w-md text-sm text-muted-foreground">
                      The same conversation as Telegram and WhatsApp. Plan your day, capture tasks and promises, set reminders, ask about anything you've saved, or send a photo.
                    </p>
                  </div>
                </div>
              </ConversationEmptyState>
            ) : (
              history.map((m, i) => {
                const day = dayLabel(m.createdAt);
                const divider = day !== lastDay;
                lastDay = day;
                return (
                  <Fragment key={m.id}>
                    {divider && (
                      <div className="flex items-center gap-3 text-[11px] font-medium text-muted-foreground">
                        <span className="h-px flex-1 bg-border" />
                        {day}
                        <span className="h-px flex-1 bg-border" />
                      </div>
                    )}
                    <ChatRow m={m} />
                    <TaskChips m={m} prev={history[i - 1]} />
                  </Fragment>
                );
              })
            )}
            {pending && (
              <Message from="user" className="opacity-70">
                <MessageContent>
                  {pending.photos > 0 && (
                    <p className="flex items-center gap-1.5 text-xs opacity-80">
                      <ImageIcon className="size-3.5" /> {pending.photos === 1 ? "Photo" : `${pending.photos} photos`}
                    </p>
                  )}
                  {pending.text && <p className="whitespace-pre-wrap">{pending.text}</p>}
                </MessageContent>
              </Message>
            )}
            {pending && !turn && (
              <Message from="assistant">
                <Shimmer className="text-sm">Sending…</Shimmer>
              </Message>
            )}
            {turn && !viewingPast && <LiveTurnBubble turn={turn} slow={chat.slow} onStop={chat.stop} onDismiss={chat.dismiss} />}
          </ConversationContent>
          <ConversationScrollButton />
        </Conversation>

        {viewingPast ? (
          <div className="mx-auto flex w-full max-w-3xl items-center gap-3 px-4 pb-4 md:px-6">
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              A past chat. Steward doesn't replay it, but still remembers what matters and can look things up from it when you ask.
            </p>
            <UIButton variant="outline" size="sm" onClick={() => setViewing(null)}>
              <ArrowLeft /> Back to current chat
            </UIButton>
          </div>
        ) : (
          <div className="mx-auto w-full max-w-3xl px-4 pb-4 md:px-6">
            {history.length === 0 && !pending && !turn && (
              <Suggestions className="mb-3">
                {SUGGESTIONS.map((s) => (
                  <Suggestion key={s} suggestion={s} onClick={(v) => setText(v)} />
                ))}
              </Suggestions>
            )}
            <TasksLine />
            <PlanUsageLine />
            <PromptInput
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              maxFiles={MAX_CHAT_IMAGES}
              maxFileSize={25 * 1024 * 1024}
              globalDrop
              onError={(e) => toast.error(e.message)}
              onSubmit={(m) => void submit(m)}
            >
              <AttachmentsInInput />
              <PromptInputBody>
                <PromptInputTextarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Message Steward…" aria-label="Message Steward" />
              </PromptInputBody>
              <PromptInputFooter>
                <PromptInputTools>
                  <PromptInputActionMenu>
                    <PromptInputActionMenuTrigger aria-label="Add">
                      <Plus className="size-4" />
                    </PromptInputActionMenuTrigger>
                    <PromptInputActionMenuContent>
                      <PromptInputActionAddAttachments label="Add photos" />
                    </PromptInputActionMenuContent>
                  </PromptInputActionMenu>
                  <span className="hidden text-xs text-muted-foreground sm:inline">Same thread as Telegram and WhatsApp · photos up to {MAX_CHAT_IMAGES}</span>
                </PromptInputTools>
                <PromptInputSubmit status={status} onStop={chat.stop} disabled={send.isPending} />
              </PromptInputFooter>
            </PromptInput>
          </div>
        )}
      </div>
    </div>
  );
}
