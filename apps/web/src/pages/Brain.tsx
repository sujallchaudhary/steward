import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Brain as BrainIcon, HelpCircle, Lightbulb, Link2, MessageSquareQuote, Plus, Scale, Search, Sparkle } from "lucide-react";
import { useDeferredValue, useState } from "react";
import { Badge, Button, Card, Empty, ErrorNote, Input, PageHeader, Select, Spinner, Textarea, cn } from "../components/ui.tsx";
import { type Note, type NoteKind, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";

const KINDS: Array<{ id: NoteKind; label: string; icon: typeof Lightbulb }> = [
  { id: "idea", label: "Ideas", icon: Lightbulb },
  { id: "decision", label: "Decisions", icon: Scale },
  { id: "thought", label: "Thoughts", icon: MessageSquareQuote },
  { id: "learning", label: "Learnings", icon: Sparkle },
  { id: "question", label: "Questions", icon: HelpCircle },
  { id: "reference", label: "References", icon: Link2 },
];
const iconFor = (k: NoteKind) => KINDS.find((x) => x.id === k)?.icon ?? BrainIcon;

export function Brain() {
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<NoteKind | "">("");
  const [tag, setTag] = useState("");
  const dq = useDeferredValue(q);
  const params = new URLSearchParams({ ...(dq && { q: dq }), ...(kind && { kind }), ...(tag && { tag }) });
  const { data, isLoading, error } = useQuery({ queryKey: ["notes", dq, kind, tag], queryFn: () => api.get<Note[]>(`/api/notes?${params}`) });

  const [draft, setDraft] = useState({ kind: "idea" as NoteKind, title: "", body: "", rationale: "", tags: "" });
  const create = useMutation({
    mutationFn: () =>
      api.post("/api/notes", {
        kind: draft.kind,
        title: draft.title,
        body: draft.body,
        rationale: draft.kind === "decision" && draft.rationale ? draft.rationale : undefined,
        tags: draft.tags.split(/[,\s]+/).filter(Boolean),
      }),
    onSuccess: () => {
      setDraft({ ...draft, title: "", body: "", rationale: "", tags: "" });
      void qc.invalidateQueries({ queryKey: ["notes"] });
    },
  });
  const archive = useMutation({
    mutationFn: (id: string) => api.patch(`/api/notes/${id}`, { archived: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["notes"] }),
  });
  const tags = [...new Set((data ?? []).flatMap((n) => n.tags))].slice(0, 20);

  return (
    <>
      <PageHeader
        title="Second brain"
        subtitle="Ideas, decisions (with why you made them), learnings and questions. Capture them by just telling Steward; ask it to recall anything later."
      />
      <div className="grid gap-5 lg:grid-cols-[1fr_22rem]">
        <div>
          <div className="mb-4 flex flex-wrap gap-2">
            <div className="relative min-w-60 flex-1">
              <Search className="absolute left-3 top-2.5 size-4 text-stone-400" />
              <Input className="pl-9" placeholder='Search, e.g. tutor, "pricing model", -draft' value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <Select className="w-40" value={kind} onChange={(e) => setKind(e.target.value as NoteKind | "")}>
              <option value="">All kinds</option>
              {KINDS.map((k) => (
                <option key={k.id} value={k.id}>{k.label}</option>
              ))}
            </Select>
          </div>
          {tags.length > 0 && (
            <div className="mb-4 flex flex-wrap gap-1.5">
              {tags.map((t) => (
                <button key={t} onClick={() => setTag(tag === t ? "" : t)}>
                  <Badge tone={tag === t ? "accent" : "neutral"}>#{t}</Badge>
                </button>
              ))}
            </div>
          )}
          {isLoading ? (
            <Spinner />
          ) : error ? (
            <ErrorNote error={error} />
          ) : !data?.length ? (
            <Card><Empty>{q || kind || tag ? "Nothing matches." : "Nothing captured yet. Tell Steward an idea in Telegram, or add one here."}</Empty></Card>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {data.map((n) => {
                const Icon = iconFor(n.kind);
                return (
                  <Card key={n.id} className="group flex flex-col gap-2 p-4">
                    <div className="flex items-start gap-2">
                      <Icon className={cn("mt-0.5 size-4 shrink-0", n.kind === "decision" ? "text-violet-500" : "text-accent")} />
                      <h3 className="flex-1 text-sm font-medium">{n.title}</h3>
                      <button onClick={() => archive.mutate(n.id)} className="text-stone-300 opacity-0 transition group-hover:opacity-100 hover:text-stone-600" aria-label="Archive">
                        <Archive className="size-4" />
                      </button>
                    </div>
                    {n.body && <p className="whitespace-pre-wrap text-sm text-stone-600 dark:text-stone-300">{n.body}</p>}
                    {n.rationale && (
                      <p className="rounded-lg bg-violet-50 px-3 py-2 text-sm text-violet-900 dark:bg-violet-950/50 dark:text-violet-200">
                        <span className="font-medium">Why: </span>
                        {n.rationale}
                      </p>
                    )}
                    <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1 text-xs text-stone-400">
                      <Badge>{n.kind}</Badge>
                      {n.tags.map((t) => (
                        <span key={t}>#{t}</span>
                      ))}
                      <span className="ml-auto">{relative(n.createdAt)}</span>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>

        <Card className="h-fit">
          <h2 className="mb-3 text-sm font-semibold">Capture</h2>
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (draft.title.trim()) create.mutate();
            }}
          >
            <Select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as NoteKind })}>
              {KINDS.map((k) => (
                <option key={k.id} value={k.id}>{k.label.replace(/s$/, "")}</option>
              ))}
            </Select>
            <Input placeholder="Title" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            <Textarea rows={4} placeholder="Details (optional)" value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
            {draft.kind === "decision" && (
              <Textarea rows={3} placeholder="Why did you decide this?" value={draft.rationale} onChange={(e) => setDraft({ ...draft, rationale: e.target.value })} />
            )}
            <Input placeholder="Tags (comma separated)" value={draft.tags} onChange={(e) => setDraft({ ...draft, tags: e.target.value })} />
            <Button variant="primary" className="w-full" type="submit" loading={create.isPending} disabled={!draft.title.trim()}>
              <Plus className="size-4" /> Save
            </Button>
            <ErrorNote error={create.error} />
          </form>
        </Card>
      </div>
    </>
  );
}
