/**
 * Learned routines (server: core/services/routines.ts): proposals waiting for your OK, active
 * routines with their steps, and the archive. A routine is a guide Steward follows with its normal
 * tools; it never grants permissions or skips an approval.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Check, ChevronRight, Pencil, Repeat, RotateCcw, X } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, Spinner, Textarea, cn } from "@/components/ui.tsx";
import { type Routine, type RoutineStep, type RoutinesResponse, api } from "@/lib/api.ts";
import { relative } from "@/lib/format.ts";

const ORIGIN: Record<Routine["origin"], string> = {
  detected: "noticed in your chats",
  asked: "you asked Steward to remember it",
  chat: "saved in chat",
  dashboard: "added here",
  task: "saved by a background task",
};

export function useRoutines() {
  return useQuery({ queryKey: ["routines"], queryFn: () => api.get<RoutinesResponse>("/api/routines") });
}

function Steps({ steps }: { steps: RoutineStep[] }) {
  return (
    <ol className="mt-2 space-y-1.5 rounded-md border bg-muted/40 px-3 py-2.5 text-[13px]">
      {steps.map((s, i) => (
        <li key={i} className="flex items-start gap-2.5">
          <span className="tabular mt-px w-4 shrink-0 text-right font-mono text-xs text-muted-foreground">{i + 1}</span>
          <span className="min-w-0 flex-1 text-foreground">
            {s.text}
            {s.argsHint && <span className="text-muted-foreground"> ({s.argsHint})</span>}
          </span>
          {s.tool && <code className="shrink-0 rounded border bg-background px-1 py-px font-mono text-[11px] text-muted-foreground">{s.tool}</code>}
        </li>
      ))}
    </ol>
  );
}

function Meta({ r }: { r: Routine }) {
  return (
    <p className="mt-0.5 text-xs text-muted-foreground">
      {ORIGIN[r.origin]} · {relative(r.createdAt)}
      {r.status === "active" && ` · used ${r.timesUsed}×${r.lastUsedAt ? `, last ${relative(r.lastUsedAt)}` : ""}`}
    </p>
  );
}

function useRoutineAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; path: "decide" | "archive" | "restore"; body?: unknown }) => api.post(`/api/routines/${v.id}/${v.path}`, v.body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["routines"] }),
  });
}

function Proposals({ items }: { items: Routine[] }) {
  const act = useRoutineAction();
  if (!items.length) return null;
  return (
    <Card className="border-brand/30">
      <CardTitle icon={<Repeat />} action={<Badge tone="accent">{items.length}</Badge>} description="Steward follows a routine only after you save it, and still asks before anything that needs your OK.">
        Save these as routines?
      </CardTitle>
      <ul className="divide-y divide-border/60">
        {items.map((r) => (
          <li key={r.id} className="py-3 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">{r.name}</p>
                {r.whenToUse && <p className="mt-0.5 text-[13px] text-muted-foreground">{r.whenToUse}</p>}
                {r.quote && <p className="mt-1 text-xs italic text-muted-foreground">You said: “{r.quote}”</p>}
                <Meta r={r} />
              </div>
              <div className="flex gap-1.5">
                <Button size="sm" variant="primary" loading={act.isPending && act.variables?.id === r.id} onClick={() => act.mutate({ id: r.id, path: "decide", body: { decision: "confirm" } })}>
                  <Check className="size-3.5" /> Save routine
                </Button>
                <Button size="sm" variant="ghost" onClick={() => act.mutate({ id: r.id, path: "decide", body: { decision: "reject" } })}>
                  <X className="size-3.5" /> No thanks
                </Button>
              </div>
            </div>
            <Steps steps={r.steps} />
          </li>
        ))}
      </ul>
      <ErrorNote error={act.error} />
    </Card>
  );
}

/** Edit name, when-to-use and steps (one per line; a line left unchanged keeps its tool hint). */
function EditRoutine({ r, onDone }: { r: Routine; onDone: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(r.name);
  const [when, setWhen] = useState(r.whenToUse);
  const [steps, setSteps] = useState(r.steps.map((s) => s.text).join("\n"));
  const save = useMutation({
    mutationFn: () => {
      const lines = steps.split("\n").map((l) => l.trim()).filter((l) => l.length >= 2);
      const next: RoutineStep[] = lines.map((text) => {
        const same = r.steps.find((s) => s.text === text);
        return same ? same : { text };
      });
      return api.patch(`/api/routines/${r.id}`, { name: name.trim(), whenToUse: when.trim(), steps: next });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["routines"] });
      onDone();
    },
  });
  return (
    <form
      className="mt-2 grid gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <Input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} />
      <Input aria-label="When to use" placeholder="When to use it" value={when} onChange={(e) => setWhen(e.target.value)} />
      <Textarea aria-label="Steps" rows={Math.min(10, Math.max(3, r.steps.length + 1))} value={steps} onChange={(e) => setSteps(e.target.value)} />
      <p className="text-xs text-muted-foreground">One step per line.</p>
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" size="sm" variant="primary" loading={save.isPending} disabled={name.trim().length < 3 || !steps.trim()}>
          Save
        </Button>
      </div>
      <ErrorNote error={save.error} />
    </form>
  );
}

function ActiveRow({ r }: { r: Routine }) {
  const act = useRoutineAction();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  return (
    <li className="group py-2.5 first:pt-0 last:pb-0">
      <div className="flex items-start gap-3">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-start gap-2 text-left"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <ChevronRight className={cn("mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-foreground">{r.name}</span>
            {r.whenToUse && <span className="block truncate text-[13px] text-muted-foreground">{r.whenToUse}</span>}
          </span>
        </button>
        <Badge className="tabular">{r.timesUsed}× used</Badge>
        <div className="flex shrink-0 gap-0.5 opacity-60 transition group-hover:opacity-100 focus-within:opacity-100">
          <Button
            size="icon"
            variant="ghost"
            aria-label="Edit"
            onClick={() => {
              setOpen(true);
              setEditing(true);
            }}
          >
            <Pencil className="size-3.5" />
          </Button>
          <Button size="icon" variant="ghost" aria-label="Archive" onClick={() => act.mutate({ id: r.id, path: "archive" })}>
            <Archive className="size-3.5" />
          </Button>
        </div>
      </div>
      {open && (
        <div className="pl-6">
          {editing ? <EditRoutine r={r} onDone={() => setEditing(false)} /> : <Steps steps={r.steps} />}
          {!editing && <Meta r={r} />}
        </div>
      )}
      <ErrorNote error={act.error} />
    </li>
  );
}

function ArchivedList({ items }: { items: Routine[] }) {
  const act = useRoutineAction();
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return (
    <div className="mt-4 border-t pt-3">
      <button type="button" className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
        Archived ({items.length})
      </button>
      {open && (
        <ul className="mt-2 divide-y divide-border/60">
          {items.map((r) => (
            <li key={r.id} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-muted-foreground">{r.name}</p>
                <p className="text-xs text-muted-foreground">
                  {r.archivedReason === "rejected" ? "turned down, won't be suggested again" : "retired"}
                  {r.archivedAt && ` · ${relative(r.archivedAt)}`}
                </p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => act.mutate({ id: r.id, path: "restore" })}>
                <RotateCcw className="size-3.5" /> Restore
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={act.error} />
    </div>
  );
}

/** The Routines section: proposals first, then active routines and the archive. */
export function Routines() {
  const q = useRoutines();
  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorNote error={q.error} />;
  const d = q.data!;
  return (
    <div className="space-y-4">
      <Proposals items={d.proposed} />
      <Card>
        <CardTitle icon={<Repeat />} description="Ways of working Steward has learned with your OK. Ask “remember how to do this” after a multi-step request.">
          Routines
        </CardTitle>
        {d.active.length ? (
          <ul className="divide-y divide-border/60">
            {d.active.map((r) => (
              <ActiveRow key={r.id} r={r} />
            ))}
          </ul>
        ) : (
          <Empty icon={<Repeat />}>No routines yet. When you repeat the same multi-step request, Steward will offer to save it as a routine.</Empty>
        )}
        <ArchivedList items={d.archived} />
      </Card>
    </div>
  );
}
