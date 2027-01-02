import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PictureOfYou } from "../components/PictureOfYou.tsx";
import { Routines } from "../components/Routines.tsx";
import { AlertTriangle, Archive, ArrowUpRight, BookOpen, Bot, Check, ChevronDown, Download, MoreHorizontal, Pencil, RotateCcw, Trash2, UserRound, X } from "lucide-react";
import { useState } from "react";
import { Button as UIButton } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, PageHeader, Select, Spinner, cn } from "../components/ui.tsx";
import { type Memory, type MemoryKind, type MemoryResponse, type SavedByTasksResponse, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { Link } from "../lib/router.tsx";

const KINDS: Array<{ value: MemoryKind; label: string }> = [
  { value: "fact", label: "Facts" },
  { value: "preference", label: "Preferences" },
  { value: "person", label: "People" },
  { value: "routine", label: "Routines" },
  { value: "plan", label: "Plans" },
  { value: "pattern", label: "Patterns" },
];
const KIND_ONE: Record<MemoryKind, string> = { fact: "Fact", preference: "Preference", person: "Person", routine: "Routine", plan: "Plan", pattern: "Pattern" };
const SOURCE: Record<string, string> = {
  stated: "you told Steward",
  reflection: "noticed in your messages",
  weekly_review: "from a weekly review",
  dashboard: "added here",
  chat: "from chat",
  task: "saved by a background task",
};

/** Text that repeats what an app, a web page or a tool returned during a background task. */
function UntrustedBadge() {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span>
          <Badge tone="warn">
            <AlertTriangle /> From app or web text
          </Badge>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-64">It repeats something an app, web page or tool returned while the task ran, so check it before relying on it.</TooltipContent>
    </Tooltip>
  );
}
const REASON: Record<string, string> = {
  superseded: "replaced by a newer version",
  outdated: "no longer true",
  wrong: "was wrong",
  expired: "its date passed",
  duplicate: "merged into a duplicate",
  stale: "suggestion never answered",
  user: "you removed it",
};

function useMemory() {
  return useQuery({ queryKey: ["memory"], queryFn: () => api.get<MemoryResponse>("/api/memory") });
}

function Meta({ m }: { m: Memory }) {
  return (
    <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground [&>*+*]:before:mr-1.5 [&>*+*]:before:text-muted-foreground/50 [&>*+*]:before:content-['·']">
      <span>{SOURCE[m.source] ?? m.source}</span>
      {m.fromUntrusted && <UntrustedBadge />}
      <span>{relative(m.createdAt)}</span>
      {m.evidenceCount > 1 && <span>mentioned {m.evidenceCount}×</span>}
      {m.expiresAt && (
        <span>
          until <span className="tabular font-mono">{m.expiresAt.slice(0, 10)}</span>
        </span>
      )}
    </p>
  );
}

function Pending({ items }: { items: Memory[] }) {
  const qc = useQueryClient();
  const decide = useMutation({
    mutationFn: (v: { id: string; decision: "confirm" | "reject" }) => api.post(`/api/memory/${v.id}/decide`, { decision: v.decision }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["memory"] }),
  });
  if (!items.length) return null;
  return (
    <Card className="mb-6">
      <CardTitle description="Noticed in your messages. Nothing is remembered until you confirm it." action={<Badge tone="accent">{items.length} to review</Badge>}>
        Should Steward remember these?
      </CardTitle>
      <ul className="divide-y divide-border/60">
        {items.map((m) => {
          const busy = decide.isPending && decide.variables?.id === m.id;
          return (
            <li key={m.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge>{KIND_ONE[m.kind] ?? m.kind}</Badge>
                  {m.replacesId && <Badge tone="warn">Replaces a current memory</Badge>}
                </div>
                <p className="mt-1.5 text-sm font-medium">{m.text}</p>
                {m.quote && <p className="mt-1.5 border-l-2 pl-3 text-[13px] text-muted-foreground">You said “{m.quote}”</p>}
                <Meta m={m} />
              </div>
              <div className="flex shrink-0 gap-1.5">
                <Button size="sm" variant="ghost" onClick={() => decide.mutate({ id: m.id, decision: "reject" })} disabled={busy}>
                  <X /> Not right
                </Button>
                <Button size="sm" variant="primary" onClick={() => decide.mutate({ id: m.id, decision: "confirm" })} disabled={busy}>
                  <Check /> Keep
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      {decide.error && (
        <div className="mt-3">
          <ErrorNote error={decide.error} />
        </div>
      )}
    </Card>
  );
}

function MemoryRow({ m }: { m: Memory }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(m.text);
  const [until, setUntil] = useState(m.expiresAt?.slice(0, 10) ?? "");
  const done = () => qc.invalidateQueries({ queryKey: ["memory"] });
  const save = useMutation({
    mutationFn: () => api.patch(`/api/memory/${m.id}`, { text: text.trim(), until: until || null }),
    onSuccess: () => {
      setEditing(false);
      void done();
    },
  });
  const retire = useMutation({ mutationFn: (reason: "outdated" | "wrong" | "user") => api.post(`/api/memory/${m.id}/retire`, { reason }), onSuccess: done });

  if (editing) {
    return (
      <li className="bg-muted/30 px-5 py-3.5">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Input value={text} onChange={(e) => setText(e.target.value)} autoFocus aria-label="Memory" />
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor={`until-${m.id}`} className="text-xs font-normal text-muted-foreground">
              True until
            </Label>
            <Input id={`until-${m.id}`} type="date" className="h-8 w-40 font-mono text-xs" value={until} onChange={(e) => setUntil(e.target.value)} />
            <div className="ml-auto flex gap-2">
              <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" type="submit" loading={save.isPending} disabled={text.trim().length < 3}>
                Save
              </Button>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">Changing the text keeps the old version in the archive.</p>
          <ErrorNote error={save.error} />
        </form>
      </li>
    );
  }
  return (
    <li className="group px-5 py-2.5 transition-colors hover:bg-muted/40">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm">{m.text}</p>
          <Meta m={m} />
        </div>
        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100">
          <Tooltip>
            <TooltipTrigger asChild>
              <UIButton variant="ghost" size="icon-xs" className="size-7 text-muted-foreground" onClick={() => setEditing(true)} aria-label="Edit">
                <Pencil />
              </UIButton>
            </TooltipTrigger>
            <TooltipContent>Edit</TooltipContent>
          </Tooltip>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <UIButton variant="ghost" size="icon-xs" className="size-7 text-muted-foreground" aria-label="Remove" disabled={retire.isPending}>
                <MoreHorizontal />
              </UIButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem onSelect={() => setEditing(true)}>
                <Pencil /> Edit
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Remove it because…</DropdownMenuLabel>
              <DropdownMenuItem onSelect={() => retire.mutate("outdated")}>
                <RotateCcw /> It's no longer true
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => retire.mutate("wrong")}>
                <X /> It's wrong
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => retire.mutate("user")}>
                <Trash2 /> Just forget it
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {retire.error && (
        <div className="mt-2">
          <ErrorNote error={retire.error} />
        </div>
      )}
    </li>
  );
}

type SavedItem = { key: string; kind: "memory" | "routine" | "note"; id: string; label: string; text: string; taskId: string | null; fromUntrusted: boolean; createdAt: string };

/**
 * What background tasks saved on their own (memories, routines, notes), with the task they came from
 * and one click to retire it. Hidden when there's nothing.
 */
function SavedByTasks() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["memory", "saved-by-tasks"], queryFn: () => api.get<SavedByTasksResponse>("/api/memory/saved-by-tasks") });
  const retire = useMutation({
    mutationFn: (item: SavedItem) =>
      item.kind === "memory"
        ? api.post(`/api/memory/${item.id}/retire`, { reason: "user" })
        : item.kind === "routine"
          ? api.post(`/api/routines/${item.id}/archive`)
          : api.patch(`/api/notes/${item.id}`, { archived: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["memory"] });
      void qc.invalidateQueries({ queryKey: ["routines"] });
    },
  });
  if (!data) return null;
  const items: SavedItem[] = [
    ...data.memories.map((m) => ({ key: `m${m.id}`, kind: "memory" as const, id: m.id, label: KIND_ONE[m.kind] ?? "Memory", text: m.text, taskId: m.agentTaskId ?? null, fromUntrusted: Boolean(m.fromUntrusted), createdAt: m.createdAt })),
    ...data.routines.map((r) => ({ key: `r${r.id}`, kind: "routine" as const, id: r.id, label: "Routine", text: r.name, taskId: r.agentTaskId ?? null, fromUntrusted: Boolean(r.fromUntrusted), createdAt: r.createdAt })),
    ...data.notes.map((n) => ({ key: `n${n.id}`, kind: "note" as const, id: n.id, label: "Note", text: n.title, taskId: n.agentTaskId ?? null, fromUntrusted: Boolean(n.fromUntrusted), createdAt: n.createdAt })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!items.length) return null;
  return (
    <Card className="mb-6">
      <CardTitle icon={<Bot />} description="Background tasks save what helps them next time without asking. Each is tagged with its task; retire anything that isn't right." action={<Badge className="tabular">{items.length}</Badge>}>
        Saved by tasks
      </CardTitle>
      <ul className="divide-y divide-border/60">
        {items.map((item) => {
          const title = item.taskId ? data.tasks[item.taskId] : undefined;
          return (
            <li key={item.key} className="flex flex-wrap items-start gap-x-4 gap-y-2 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge>{item.label}</Badge>
                  {item.fromUntrusted && <UntrustedBadge />}
                </div>
                <p className="mt-1.5 text-sm">{item.text}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {title ? (
                    <Link href="/background" className="hover:text-foreground hover:underline">
                      from “{title}”
                    </Link>
                  ) : (
                    "from a background task"
                  )}{" "}
                  · {relative(item.createdAt)}
                </p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => retire.mutate(item)} disabled={retire.isPending && retire.variables?.key === item.key} title={item.kind === "memory" ? "Stop remembering it (kept in the archive)" : "Archive it"}>
                <Archive /> {item.kind === "memory" ? "Retire" : "Archive"}
              </Button>
            </li>
          );
        })}
      </ul>
      {retire.error && (
        <div className="mt-3">
          <ErrorNote error={retire.error} />
        </div>
      )}
    </Card>
  );
}

function AddMemory() {
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [kind, setKind] = useState<MemoryKind>("fact");
  const add = useMutation({
    mutationFn: () => api.post("/api/memory", { text: text.trim(), kind }),
    onSuccess: () => {
      setText("");
      void qc.invalidateQueries({ queryKey: ["memory"] });
    },
  });
  return (
    <form
      className="flex flex-wrap gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        add.mutate();
      }}
    >
      <Input className="min-w-60 flex-1" placeholder="Add something Steward should know, e.g. “I don't take meetings before 10”" value={text} onChange={(e) => setText(e.target.value)} aria-label="New memory" />
      <Select className="w-36" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind)} aria-label="Kind">
        {KINDS.map((k) => (
          <option key={k.value} value={k.value}>
            {k.label.replace(/s$/, "")}
          </option>
        ))}
      </Select>
      <Button type="submit" variant="primary" loading={add.isPending} disabled={text.trim().length < 3}>
        Add
      </Button>
      {add.error && (
        <div className="w-full">
          <ErrorNote error={add.error} />
        </div>
      )}
    </form>
  );
}

function ArchiveList({ items }: { items: Memory[] }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const restore = useMutation({ mutationFn: (id: string) => api.post(`/api/memory/${id}/restore`), onSuccess: () => qc.invalidateQueries({ queryKey: ["memory"] }) });
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="overflow-hidden rounded-lg border bg-card text-card-foreground shadow-xs">
      <CollapsibleTrigger asChild>
        <button className="flex w-full items-start gap-3 px-5 py-4 text-left transition-colors hover:bg-muted/40">
          <Archive className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-2 text-sm font-semibold tracking-tight">
              Archive <span className="tabular font-mono text-xs font-normal text-muted-foreground">{items.length}</span>
            </p>
            <p className="mt-0.5 text-[13px] text-muted-foreground">Nothing is deleted. Corrections, expired plans and things you removed end up here, with the reason.</p>
          </div>
          <ChevronDown className={cn("mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="divide-y divide-border/60 border-t">
          {items.map((m) => (
            <li key={m.id} className="group flex items-center gap-3 px-5 py-2.5 transition-colors hover:bg-muted/40">
              <div className="min-w-0 flex-1">
                <p className="text-sm text-muted-foreground line-through decoration-muted-foreground/40">{m.text}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {m.status === "rejected" ? "you said it wasn't right" : (REASON[m.retiredReason ?? ""] ?? "retired")}
                  {m.validTo && ` · ${relative(m.validTo)}`}
                </p>
              </div>
              <Badge className="hidden sm:inline-flex">{KIND_ONE[m.kind] ?? m.kind}</Badge>
              {m.status === "expired" && m.retiredReason !== "superseded" && (
                <Button size="sm" variant="ghost" onClick={() => restore.mutate(m.id)} disabled={restore.isPending && restore.variables === m.id} title="Bring it back">
                  <RotateCcw /> Restore
                </Button>
              )}
            </li>
          ))}
          {!items.length && (
            <li>
              <Empty icon={<Archive />}>The archive is empty.</Empty>
            </li>
          )}
        </ul>
        {restore.error && (
          <div className="border-t px-5 py-3">
            <ErrorNote error={restore.error} />
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The Manual of Me, read-only here so everything Steward knows about you is on one page. */
function Manual({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const body = text.trim();
  const long = body.length > 600;
  return (
    <Card className="mb-6">
      <CardTitle
        icon={<BookOpen />}
        description="The longer picture of how you work, written during onboarding and in conversation. It's in every conversation."
        action={
          <Link href="/settings" className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
            Edit in Settings <ArrowUpRight className="size-3" />
          </Link>
        }
      >
        Manual of Me
      </CardTitle>
      {body ? (
        <>
          <div className={cn("rounded-md border bg-muted/30 px-4 py-3 text-[13px] leading-relaxed whitespace-pre-wrap text-foreground", long && !open && "max-h-40 overflow-hidden")}>{body}</div>
          {long && (
            <Button size="sm" variant="ghost" className="mt-2 -ml-2" onClick={() => setOpen(!open)}>
              <ChevronDown className={cn("transition-transform", open && "rotate-180")} />
              {open ? "Show less" : "Show all"}
            </Button>
          )}
        </>
      ) : (
        <Empty icon={<UserRound />}>Empty for now. Onboarding fills it in: say hi to Steward.</Empty>
      )}
    </Card>
  );
}

function Known({ items }: { items: Memory[] }) {
  const [kind, setKind] = useState<MemoryKind | "all">("all");
  const groups = KINDS.map((k) => ({ ...k, items: items.filter((m) => m.kind === k.value) })).filter((g) => g.items.length);
  const shown = kind === "all" ? groups : groups.filter((g) => g.value === kind);
  return (
    <section className="mb-6 overflow-hidden rounded-lg border bg-card text-card-foreground shadow-xs">
      <div className="space-y-4 px-5 pt-5 pb-4">
        <CardTitle description="Confirmed and current. Steward uses these in every conversation." action={<Badge className="tabular">{items.length}</Badge>}>
          What Steward knows
        </CardTitle>
        <div className="-mt-1">
          <AddMemory />
        </div>
        {groups.length > 1 && (
          <div className="-mx-1 overflow-x-auto px-1">
            <Tabs value={kind} onValueChange={(v) => setKind(v as MemoryKind | "all")}>
              <TabsList>
                <TabsTrigger value="all" className="px-3">
                  All <span className="tabular font-mono text-xs text-muted-foreground">{items.length}</span>
                </TabsTrigger>
                {groups.map((g) => (
                  <TabsTrigger key={g.value} value={g.value} className="px-3">
                    {g.label} <span className="tabular font-mono text-xs text-muted-foreground">{g.items.length}</span>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
        )}
      </div>
      {groups.length ? (
        <div className="divide-y border-t">
          {shown.map((g) => (
            <div key={g.value}>
              {kind === "all" && <p className="border-b bg-muted/30 px-5 py-1.5 text-xs font-medium text-muted-foreground">{g.label}</p>}
              <ul className="divide-y divide-border/60">
                {g.items.map((m) => (
                  <MemoryRow key={m.id} m={m} />
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <div className="border-t">
          <Empty icon={<UserRound />}>Nothing yet. Tell Steward about yourself in chat (“remember that I…”), or add something above.</Empty>
        </div>
      )}
    </section>
  );
}

export function MemoryPage() {
  const { data, isLoading, error } = useMemory();
  if (isLoading) return <Spinner />;
  if (error || !data) return <ErrorNote error={error} />;
  return (
    <>
      <PageHeader
        title="Memory"
        subtitle="What Steward remembers about you. It's in every conversation, it changes only with your words or your OK, and every change is kept."
        actions={
          <Button size="sm" onClick={() => window.location.assign("/api/memory/export")}>
            <Download /> Export
          </Button>
        }
      />
      <Pending items={data.pending} />
      <SavedByTasks />
      <div className="mb-6">
        <PictureOfYou />
      </div>
      <Known items={data.current} />
      <div className="mb-6">
        <Routines />
      </div>
      <Manual text={data.manualMd} />
      <ArchiveList items={data.archive} />
    </>
  );
}
