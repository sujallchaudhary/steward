/**
 * The full-page conversation, built on Vercel's open-source AI Elements (shadcn-style components in
 * components/ai-elements: Conversation, Message, PromptInput, Attachments, Suggestion, Shimmer).
 * It's the same single thread as Telegram and WhatsApp (GET /api/messages, POST /api/chat): replies
 * render as markdown, photos can be attached, pasted or dropped, and every reply can be rated.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing, Check, Copy, ImageIcon, MessageSquare, Plus } from "lucide-react";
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
import { ImageAttachError, filesToPayload } from "../components/ImageAttach.tsx";
import { ErrorNote, Monogram, cn } from "../components/ui.tsx";
import { type ChatMessage, MAX_CHAT_IMAGES, api } from "../lib/api.ts";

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
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Monogram className="size-4" />
        <span className="font-medium text-foreground">Steward</span>
        {proactive && (
          <span className="inline-flex items-center gap-1 rounded-md border px-1.5 py-px text-[10px] font-medium">
            <BellRing className="size-3" /> Reached out
          </span>
        )}
        <span className="tabular font-mono text-[10px]">{time(m.createdAt)}</span>
      </div>
      <MessageContent className={cn(proactive && "border-l-2 border-brand/50 pl-3")}>
        <MessageResponse>{m.content}</MessageResponse>
      </MessageContent>
      <MessageActions className="opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        <CopyAction text={m.content} />
        {m.traceId && <FeedbackBar m={m as ChatMessage & { traceId: string }} />}
      </MessageActions>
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
  const { data: history = [], isLoading, error } = useQuery({ queryKey: ["messages", "page"], queryFn: () => api.get<ChatMessage[]>("/api/messages?limit=200") });
  const [pending, setPending] = useState<{ text: string; photos: number } | null>(null);
  const [text, setText] = useState("");

  const send = useMutation({
    mutationFn: async (m: { text: string; files: File[] }) => {
      const images = m.files.length ? await filesToPayload(m.files) : undefined;
      return api.post<{ reply: string }>("/api/chat", { text: m.text, ...(images && { images }) });
    },
    onError: (e) => toast.error(e instanceof ImageAttachError || e instanceof Error ? e.message : String(e)),
    onSettled: async () => {
      await qc.invalidateQueries(); // the agent may have changed tasks, plans, notes…
      setPending(null);
    },
  });

  const submit = async (msg: PromptInputMessage) => {
    const t = msg.text.trim();
    if ((!t && !msg.files.length) || send.isPending) return;
    const files = await partsToFiles(msg.files.filter((f) => f.mediaType?.startsWith("image/")));
    setPending({ text: t, photos: files.length });
    setText("");
    send.mutate({ text: t, files });
  };

  let lastDay = "";
  const status = send.isPending ? "submitted" : send.isError ? "error" : undefined;

  return (
    <div className="-mx-4 -my-6 flex h-[calc(100svh-3rem)] flex-col md:-mx-8 md:-my-8">
      <Conversation className="min-h-0 flex-1">
        <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-4 py-6 md:px-6">
          {error ? (
            <ErrorNote error={error} />
          ) : !isLoading && history.length === 0 && !pending ? (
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
            history.map((m) => {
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
                </Fragment>
              );
            })
          )}
          {pending && (
            <>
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
              <Message from="assistant">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Monogram className="size-4" />
                  <Shimmer className="text-sm">Steward is working on it…</Shimmer>
                </div>
              </Message>
            </>
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <div className="mx-auto w-full max-w-3xl px-4 pb-4 md:px-6">
        {history.length === 0 && !pending && (
          <Suggestions className="mb-3">
            {SUGGESTIONS.map((s) => (
              <Suggestion key={s} suggestion={s} onClick={(v) => setText(v)} />
            ))}
          </Suggestions>
        )}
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
            <PromptInputSubmit status={status} disabled={send.isPending} />
          </PromptInputFooter>
        </PromptInput>
      </div>
    </div>
  );
}
