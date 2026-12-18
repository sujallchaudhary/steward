import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Brain as BrainIcon, HelpCircle, Lightbulb, Link2, MessageSquareQuote, Plus, Scale, Search, Sparkle, X } from "lucide-react";
import { useDeferredValue, useState } from "react";
import { Button as UIButton } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, PageHeader, Select, Spinner, Textarea, cn } from "../components/ui.tsx";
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
const singular = (k: NoteKind) => (KINDS.find((x) => x.id === k)?.label ?? k).replace(/s$/, "");

function NoteRow({ n, onArchive, archiving }: { n: Note; onArchive: () => void; archiving: boolean }) {
  const Icon = iconFor(n.kind);
  return (
    <li className="group flex items-start gap-3 px-5 py-3.5 transition-colors hover:bg-muted/40">
      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground">
        <Icon className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-3">
          <h3 className="min-w-0 flex-1 text-sm font-medium leading-snug">{n.title}</h3>
          <span className="shrink-0 pt-px text-xs text-muted-foreground">{relative(n.createdAt)}</span>
        </div>
        {n.body && <p className="mt-1 line-clamp-3 text-[13px] leading-relaxed whitespace-pre-wrap text-muted-foreground">{n.body}</p>}
        {n.rationale && (
          <p className="mt-2 border-l-2 pl-3 text-[13px] leading-relaxed text-foreground">
            <span className="font-medium text-muted-foreground">Why: </span>
            {n.rationale}
          </p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Badge>{singular(n.kind)}</Badge>
          {n.tags.map((t) => (
            <span key={t} className="font-mono text-[11px] text-muted-foreground">
              #{t}
            </span>
          ))}
        </div>
      </div>
      <Tooltip>
        <TooltipTrigger asChild>
          <UIButton
            variant="ghost"
            size="icon-xs"
            onClick={onArchive}
            disabled={archiving}
            aria-label={`Archive ${n.title}`}
            className="size-7 text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100"
          >
            <Archive />
          </UIButton>
        </TooltipTrigger>
        <TooltipContent>Archive</TooltipContent>
      </Tooltip>
    </li>
  );
}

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
  const filtered = Boolean(q || kind || tag);

  return (
    <>
      <PageHeader
        title="Second brain"
        subtitle="Ideas, decisions (with why you made them), learnings and questions. Capture them by telling Steward; ask it to recall anything later."
      />
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-60 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input className="pl-9" placeholder='Search, e.g. tutor, "pricing model", -draft' value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search notes" />
              {q && (
                <UIButton variant="ghost" size="icon-xs" className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground" onClick={() => setQ("")} aria-label="Clear search">
                  <X />
                </UIButton>
              )}
            </div>
          </div>
          <div className="-mx-1 overflow-x-auto px-1">
            <Tabs value={kind || "all"} onValueChange={(v) => setKind(v === "all" ? "" : (v as NoteKind))}>
              <TabsList>
                <TabsTrigger value="all" className="px-3">
                  All
                </TabsTrigger>
                {KINDS.map((k) => (
                  <TabsTrigger key={k.id} value={k.id} className="px-3">
                    {k.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
          {tags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-xs text-muted-foreground">Tags</span>
              {tags.map((t) => (
                <button
                  key={t}
                  onClick={() => setTag(tag === t ? "" : t)}
                  aria-pressed={tag === t}
                  className={cn(
                    "inline-flex h-6 items-center rounded-md border px-2 font-mono text-[11px] transition-colors",
                    tag === t ? "border-brand/30 bg-brand-soft text-brand" : "bg-card text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  #{t}
                </button>
              ))}
              {tag && (
                <button onClick={() => setTag("")} className="ml-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                  Clear
                </button>
              )}
            </div>
          )}

          <section className="overflow-hidden rounded-lg border bg-card text-card-foreground shadow-xs">
            <header className="flex items-center justify-between gap-3 border-b px-5 py-2.5">
              <p className="text-xs font-medium text-muted-foreground">{filtered ? "Results" : "All notes"}</p>
              {data && <span className="tabular font-mono text-xs text-muted-foreground">{data.length}</span>}
            </header>
            {isLoading ? (
              <Spinner />
            ) : error ? (
              <div className="p-5">
                <ErrorNote error={error} />
              </div>
            ) : !data?.length ? (
              <Empty icon={filtered ? <Search /> : <BrainIcon />}>{filtered ? "Nothing matches." : "Nothing captured yet. Tell Steward an idea in Telegram, or add one here."}</Empty>
            ) : (
              <ul className="divide-y divide-border/60">
                {data.map((n) => (
                  <NoteRow key={n.id} n={n} onArchive={() => archive.mutate(n.id)} archiving={archive.isPending && archive.variables === n.id} />
                ))}
              </ul>
            )}
            {archive.error && (
              <div className="border-t p-3">
                <ErrorNote error={archive.error} />
              </div>
            )}
          </section>
        </div>

        <Card className="lg:sticky lg:top-6">
          <CardTitle icon={<Plus />} description="Or just tell Steward in chat.">
            Capture
          </CardTitle>
          <form
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (draft.title.trim()) create.mutate();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="note-kind" className="text-xs text-muted-foreground">
                Kind
              </Label>
              <Select id="note-kind" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as NoteKind })}>
                {KINDS.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.label.replace(/s$/, "")}
                  </option>
                ))}
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="note-title" className="text-xs text-muted-foreground">
                Title
              </Label>
              <Input id="note-title" placeholder="The idea in one line" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="note-body" className="text-xs text-muted-foreground">
                Details
              </Label>
              <Textarea id="note-body" rows={4} placeholder="Optional" value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
            </div>
            {draft.kind === "decision" && (
              <div className="grid gap-1.5">
                <Label htmlFor="note-why" className="text-xs text-muted-foreground">
                  Why did you decide this?
                </Label>
                <Textarea id="note-why" rows={3} placeholder="The reasoning you'll want later" value={draft.rationale} onChange={(e) => setDraft({ ...draft, rationale: e.target.value })} />
              </div>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="note-tags" className="text-xs text-muted-foreground">
                Tags
              </Label>
              <Input id="note-tags" placeholder="Comma separated" value={draft.tags} onChange={(e) => setDraft({ ...draft, tags: e.target.value })} />
            </div>
            <Button variant="primary" className="w-full" type="submit" loading={create.isPending} disabled={!draft.title.trim()}>
              Save {singular(draft.kind).toLowerCase()}
            </Button>
            <ErrorNote error={create.error} />
          </form>
        </Card>
      </div>
    </>
  );
}
