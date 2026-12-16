import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, BookOpen, Check, Download, Pencil, Plus, RotateCcw, X } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, PageHeader, Select, Spinner, cn } from "../components/ui.tsx";
import { type Memory, type MemoryKind, type MemoryResponse, api } from "../lib/api.ts";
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
const SOURCE: Record<string, string> = {
  stated: "you told Steward",
  reflection: "noticed in your messages",
  weekly_review: "from a weekly review",
  dashboard: "added here",
  chat: "from chat",
};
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
    <p className="mt-0.5 text-[11.5px] text-stone-500 dark:text-stone-400">
      {SOURCE[m.source] ?? m.source} · {relative(m.createdAt)}
      {m.evidenceCount > 1 && ` · mentioned ${m.evidenceCount}×`}
      {m.expiresAt && ` · until ${m.expiresAt.slice(0, 10)}`}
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
    <Card className="mb-5 ring-amber-200/80 dark:ring-amber-900/60">
      <CardTitle action={<Badge tone="accent">{items.length}</Badge>}>Should Steward remember these?</CardTitle>
      <ul className="divide-y divide-[var(--hairline)]">
        {items.map((m) => (
          <li key={m.id} className="flex flex-wrap items-start gap-3 py-3 first:pt-0 last:pb-0">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">
                <Badge className="mr-1.5">{m.kind}</Badge>
                {m.text}
              </p>
              {m.quote && <p className="mt-1 text-[12.5px] italic text-stone-500 dark:text-stone-400">You said: “{m.quote}”</p>}
              {m.replacesId && <p className="mt-0.5 text-[11.5px] text-amber-700 dark:text-amber-400">Replaces something Steward remembers now.</p>}
              <Meta m={m} />
            </div>
            <div className="flex gap-1.5">
              <Button size="sm" variant="primary" onClick={() => decide.mutate({ id: m.id, decision: "confirm" })}>
                <Check className="size-3.5" /> Keep
              </Button>
              <Button size="sm" variant="ghost" onClick={() => decide.mutate({ id: m.id, decision: "reject" })}>
                <X className="size-3.5" /> Not right
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <ErrorNote error={decide.error} />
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
      <li className="py-3">
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Input value={text} onChange={(e) => setText(e.target.value)} autoFocus />
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-xs text-stone-500">True until</label>
            <Input type="date" className="w-44" value={until} onChange={(e) => setUntil(e.target.value)} />
            <Button size="sm" variant="primary" type="submit" loading={save.isPending} disabled={text.trim().length < 3}>
              Save
            </Button>
            <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
          <p className="text-[11.5px] text-stone-500">Changing the text keeps the old version in the archive.</p>
          <ErrorNote error={save.error} />
        </form>
      </li>
    );
  }
  return (
    <li className="group flex items-start gap-3 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="text-sm">{m.text}</p>
        <Meta m={m} />
      </div>
      <div className="flex shrink-0 gap-0.5 opacity-60 transition group-hover:opacity-100">
        <button className="rounded-md p-1.5 text-stone-500 hover:bg-stone-100 dark:hover:bg-stone-800" onClick={() => setEditing(true)} aria-label="Edit">
          <Pencil className="size-3.5" />
        </button>
        <Select
          aria-label="Remove"
          className="h-7 w-auto py-0 pl-2 pr-6 text-xs"
          value=""
          onChange={(e) => e.target.value && retire.mutate(e.target.value as "outdated" | "wrong" | "user")}
        >
          <option value="">Remove…</option>
          <option value="outdated">No longer true</option>
          <option value="wrong">It's wrong</option>
          <option value="user">Just forget it</option>
        </Select>
      </div>
      <ErrorNote error={retire.error} />
    </li>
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
      <Input className="min-w-60 flex-1" placeholder="Add something Steward should know, e.g. “I don't take meetings before 10”" value={text} onChange={(e) => setText(e.target.value)} />
      <Select className="w-36" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind)} aria-label="Kind">
        {KINDS.map((k) => (
          <option key={k.value} value={k.value}>
            {k.label.replace(/s$/, "")}
          </option>
        ))}
      </Select>
      <Button type="submit" loading={add.isPending} disabled={text.trim().length < 3}>
        <Plus className="size-4" /> Add
      </Button>
      <ErrorNote error={add.error} />
    </form>
  );
}

function ArchiveList({ items }: { items: Memory[] }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const restore = useMutation({ mutationFn: (id: string) => api.post(`/api/memory/${id}/restore`), onSuccess: () => qc.invalidateQueries({ queryKey: ["memory"] }) });
  return (
    <Card>
      <CardTitle
        icon={<Archive className="size-4 text-stone-500" />}
        action={
          <Button size="sm" variant="ghost" onClick={() => setOpen(!open)}>
            {open ? "Hide" : `Show ${items.length}`}
          </Button>
        }
      >
        Archive
      </CardTitle>
      <p className="text-[12.5px] text-stone-500 dark:text-stone-400">Nothing is deleted. Corrections, expired plans and things you removed end up here, with the reason.</p>
      {open && (
        <ul className="mt-3 divide-y divide-[var(--hairline)]">
          {items.map((m) => (
            <li key={m.id} className="flex items-start gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className={cn("text-sm text-stone-500 line-through decoration-stone-300 dark:decoration-stone-600")}>{m.text}</p>
                <p className="text-[11.5px] text-stone-500">
                  {m.status === "rejected" ? "you said it wasn't right" : (REASON[m.retiredReason ?? ""] ?? "retired")}
                  {m.validTo && ` · ${relative(m.validTo)}`}
                </p>
              </div>
              {m.status === "expired" && m.retiredReason !== "superseded" && (
                <Button size="sm" variant="ghost" onClick={() => restore.mutate(m.id)} title="Bring it back">
                  <RotateCcw className="size-3.5" /> Restore
                </Button>
              )}
            </li>
          ))}
          {!items.length && <Empty>The archive is empty.</Empty>}
        </ul>
      )}
      <ErrorNote error={restore.error} />
    </Card>
  );
}

/** The Manual of Me, read-only here so everything Steward knows about you is on one page. */
function Manual({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const body = text.trim();
  const long = body.length > 600;
  return (
    <Card className="mb-5">
      <CardTitle
        icon={<BookOpen className="size-4 text-stone-500" />}
        action={
          <Link href="/settings" className="text-xs text-stone-500 underline-offset-2 hover:underline">
            Edit in Settings
          </Link>
        }
      >
        Manual of Me
      </CardTitle>
      {body ? (
        <>
          <div className={cn("relative whitespace-pre-wrap text-[13.5px] leading-relaxed text-stone-700 dark:text-stone-300", long && !open && "max-h-40 overflow-hidden")}>
            {body}
            {long && !open && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-[var(--surface)] to-transparent" />}
          </div>
          {long && (
            <Button size="sm" variant="ghost" className="mt-2" onClick={() => setOpen(!open)}>
              {open ? "Show less" : "Show all"}
            </Button>
          )}
        </>
      ) : (
        <Empty>Empty for now. Onboarding fills it in: say hi to Steward.</Empty>
      )}
      <p className="mt-3 text-[11.5px] text-stone-500">The longer picture of how you work, written during onboarding and in conversation. It's in every conversation, alongside the memories below.</p>
    </Card>
  );
}

export function MemoryPage() {
  const { data, isLoading, error } = useMemory();
  if (isLoading) return <Spinner />;
  if (error || !data) return <ErrorNote error={error} />;
  const groups = KINDS.map((k) => ({ ...k, items: data.current.filter((m) => m.kind === k.value) })).filter((g) => g.items.length);
  return (
    <>
      <PageHeader
        eyebrow="Grow"
        title="Memory"
        subtitle="What Steward remembers about you. It's in every conversation, it changes only with your words or your OK, and every change is kept."
        actions={
          <Button size="sm" onClick={() => window.location.assign("/api/memory/export")}>
            <Download className="size-3.5" /> Export
          </Button>
        }
      />
      <Pending items={data.pending} />
      <Manual text={data.manualMd} />
      <Card className="mb-5">
        <CardTitle action={<Badge>{data.current.length}</Badge>}>What Steward knows</CardTitle>
        <AddMemory />
        {groups.length ? (
          <div className="mt-4 grid gap-x-8 gap-y-4 md:grid-cols-2">
            {groups.map((g) => (
              <section key={g.value}>
                <p className="label mb-1">{g.label}</p>
                <ul className="divide-y divide-[var(--hairline)]">
                  {g.items.map((m) => (
                    <MemoryRow key={m.id} m={m} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        ) : (
          <Empty>Nothing yet. Tell Steward about yourself in chat (“remember that I…”), or add something above.</Empty>
        )}
      </Card>
      <ArchiveList items={data.archive} />
    </>
  );
}
