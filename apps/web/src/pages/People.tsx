/**
 * People: a light personal CRM (who to keep in touch with, last contact, birthdays, open promises)
 * and the briefs Steward prepares before meetings with other people. Data: /api/people, /api/meetings.
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, CalendarClock, Check, Download, MoreHorizontal, Plus, Search, Users } from "lucide-react";
import { Button as UIButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, PageHeader, Select, Spinner, StatusDot, Textarea, cn } from "../components/ui.tsx";
import { type Person, type PersonDetail, type PersonInput, type SettingsResponse, type UpcomingMeeting, type UpcomingMeetings, api } from "../lib/api.ts";
import { dayTime, relative } from "../lib/format.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const CADENCES: Array<{ days: number | null; label: string }> = [
  { days: null, label: "No cadence" },
  { days: 7, label: "Weekly" },
  { days: 14, label: "Every 2 weeks" },
  { days: 30, label: "Monthly" },
  { days: 91, label: "Quarterly" },
  { days: 365, label: "Yearly" },
];

export function cadenceLabel(days: number | null): string {
  if (!days) return "—";
  const named = CADENCES.find((c) => c.days === days);
  if (named) return named.label;
  return days % 7 === 0 ? `Every ${days / 7} weeks` : `Every ${days} days`;
}

const birthdayLabel = (p: Person) => (p.birthdayMonth && p.birthdayDay ? `${p.birthdayDay} ${MONTHS[p.birthdayMonth - 1]}${p.birthdayYear ? ` ${p.birthdayYear}` : ""}` : null);
/** "4 Mar" or "4 Mar 1990" for the birthday field (the server reads either back). */
const birthdayValue = (p: Person) => birthdayLabel(p) ?? "";

/** "3 days ago"; a contact logged a moment ahead of this browser's clock reads as "just now". */
const since = (iso: string) => (new Date(iso).getTime() > Date.now() ? "just now" : relative(iso));

function initials(name: string) {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "")).toUpperCase();
}

function Initials({ name, className }: { name: string; className?: string }) {
  return (
    <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-full border bg-muted text-[11px] font-semibold text-muted-foreground", className)} aria-hidden>
      {initials(name)}
    </span>
  );
}

/** Overdue (cadence passed), due soon (within 20% of the cadence), on track, or no cadence. */
function contactStatus(p: Person): { tone: "bad" | "warn" | "good" | "neutral"; label: string } {
  if (p.overdueDays === null) return { tone: "neutral", label: "No cadence" };
  if (p.overdueDays > 0) return { tone: "bad", label: `Overdue ${p.overdueDays}d` };
  if (p.cadenceDays && -p.overdueDays <= Math.max(1, Math.round(p.cadenceDays * 0.2))) return { tone: "warn", label: `Due in ${-p.overdueDays}d` };
  return { tone: "good", label: "On track" };
}

function usePeople(all: boolean) {
  return useQuery({ queryKey: ["people", all], queryFn: () => api.get<Person[]>(`/api/people${all ? "?all=1" : ""}`) });
}

// ---------- Person form (add dialog and detail sheet) ----------

interface FormState {
  name: string;
  relationship: string;
  cadence: string;
  birthday: string;
  emails: string;
  aliases: string;
  notes: string;
}
const emptyForm: FormState = { name: "", relationship: "", cadence: "", birthday: "", emails: "", aliases: "", notes: "" };
const formOf = (p: Person): FormState => ({
  name: p.name,
  relationship: p.relationship ?? "",
  cadence: p.cadenceDays ? String(p.cadenceDays) : "",
  birthday: birthdayValue(p),
  emails: p.emails.join(", "),
  aliases: p.aliases.join(", "),
  notes: p.notes ?? "",
});
const list = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
const toInput = (f: FormState): PersonInput => ({
  name: f.name.trim(),
  relationship: f.relationship.trim() || null,
  cadence: f.cadence ? Number(f.cadence) : null,
  birthday: f.birthday.trim() || null,
  emails: list(f.emails),
  aliases: list(f.aliases),
  notes: f.notes.trim() || null,
});

function PersonFields({ f, set, autoFocus }: { f: FormState; set: (patch: Partial<FormState>) => void; autoFocus?: boolean }) {
  const custom = f.cadence && !CADENCES.some((c) => String(c.days ?? "") === f.cadence);
  return (
    <div className="grid gap-4">
      <div className="grid gap-1.5">
        <Label htmlFor="p-name">Name</Label>
        <Input id="p-name" value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="Priya Sharma" autoFocus={autoFocus} />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="p-rel">Relationship</Label>
        <Input id="p-rel" value={f.relationship} onChange={(e) => set({ relationship: e.target.value })} placeholder="Sister, manager at Acme, college friend" />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor="p-cad">Keep in touch</Label>
          <Select id="p-cad" value={f.cadence} onChange={(e) => set({ cadence: e.target.value })}>
            {CADENCES.map((c) => (
              <option key={c.label} value={c.days ?? ""}>
                {c.label}
              </option>
            ))}
            {custom && <option value={f.cadence}>{cadenceLabel(Number(f.cadence))}</option>}
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="p-bday">Birthday</Label>
          <Input id="p-bday" value={f.birthday} onChange={(e) => set({ birthday: e.target.value })} placeholder="March 4 or 1990-03-04" />
        </div>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="p-email">Emails</Label>
        <Input id="p-email" value={f.emails} onChange={(e) => set({ emails: e.target.value })} placeholder="priya@acme.com" />
        <p className="text-xs text-muted-foreground">Used to recognise them in calendar invites. Separate with commas.</p>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="p-alias">Also called</Label>
        <Input id="p-alias" value={f.aliases} onChange={(e) => set({ aliases: e.target.value })} placeholder="Mom, P" />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="p-notes">Notes</Label>
        <Textarea id="p-notes" value={f.notes} onChange={(e) => set({ notes: e.target.value })} placeholder="Kids' names, what they're working on, how they like to be reached" rows={3} />
      </div>
    </div>
  );
}

function AddPersonDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<FormState>(emptyForm);
  const add = useMutation({
    mutationFn: () => api.post<Person>("/api/people", toInput(f)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["people"] });
      setF(emptyForm);
      onOpenChange(false);
    },
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add person</DialogTitle>
          <DialogDescription>Steward nudges you when a keep-in-touch cadence runs out and the day before a birthday.</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (f.name.trim()) add.mutate();
          }}
          className="grid gap-4"
        >
          <PersonFields f={f} set={(patch) => setF((s) => ({ ...s, ...patch }))} autoFocus />
          <ErrorNote error={add.error} />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={add.isPending} disabled={!f.name.trim()}>
              Add person
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PersonSheet({ id, tz, onClose }: { id: string | null; tz: string; onClose: () => void }) {
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: ["person", id], queryFn: () => api.get<PersonDetail>(`/api/people/${id}`), enabled: Boolean(id) });
  const [f, setF] = useState<FormState | null>(null);
  const p = detail.data?.person;
  const form = f ?? (p ? formOf(p) : null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["people"] });
    void qc.invalidateQueries({ queryKey: ["person", id] });
  };
  const save = useMutation({
    mutationFn: () => api.patch<Person>(`/api/people/${id}`, toInput(form!)),
    onSuccess: () => {
      setF(null);
      refresh();
    },
  });
  const contact = useMutation({ mutationFn: () => api.post(`/api/people/${id}/contact`), onSuccess: refresh });
  const archive = useMutation({
    mutationFn: (restore: boolean) => api.post(`/api/people/${id}/archive`, { restore }),
    onSuccess: () => {
      refresh();
      onClose();
    },
  });
  const close = () => {
    setF(null);
    onClose();
  };
  const status = p ? contactStatus(p) : null;
  return (
    <Sheet open={Boolean(id)} onOpenChange={(o) => !o && close()}>
      <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-md">
        {!p || !form ? (
          <Spinner />
        ) : (
          <>
            <SheetHeader className="border-b pb-4">
              <div className="flex items-center gap-3">
                <Initials name={p.name} className="size-10 text-sm" />
                <div className="min-w-0">
                  <SheetTitle className="truncate">{p.name}</SheetTitle>
                  <SheetDescription className="truncate">{p.relationship ?? "No relationship set"}</SheetDescription>
                </div>
              </div>
              <div className="mt-3 grid grid-cols-3 gap-px overflow-hidden rounded-md border bg-border text-xs [&>*]:bg-card">
                <div className="px-3 py-2">
                  <p className="text-muted-foreground">Last contact</p>
                  <p className="mt-0.5 truncate font-medium">{p.lastContactAt ? since(p.lastContactAt) : "Never logged"}</p>
                </div>
                <div className="px-3 py-2">
                  <p className="text-muted-foreground">Cadence</p>
                  <p className="mt-0.5 truncate font-medium">{cadenceLabel(p.cadenceDays)}</p>
                </div>
                <div className="px-3 py-2">
                  <p className="text-muted-foreground">Status</p>
                  <p className="mt-0.5">{status && <StatusDot tone={status.tone}>{status.label}</StatusDot>}</p>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" onClick={() => contact.mutate()} loading={contact.isPending}>
                  <Check /> Talked today
                </Button>
                {p.archivedAt ? (
                  <Button size="sm" variant="ghost" onClick={() => archive.mutate(true)} loading={archive.isPending}>
                    <ArchiveRestore /> Restore
                  </Button>
                ) : (
                  <Button size="sm" variant="ghost" onClick={() => archive.mutate(false)} loading={archive.isPending}>
                    <Archive /> Archive
                  </Button>
                )}
              </div>
            </SheetHeader>

            <div className="space-y-6 p-4">
              <section>
                <h3 className="mb-2 text-xs font-medium text-muted-foreground">Open promises and follow-ups</h3>
                {detail.data!.promises.length ? (
                  <ul className="divide-y divide-border/60 rounded-md border">
                    {detail.data!.promises.map((t) => (
                      <li key={t.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                        <span className="min-w-0 truncate">{t.title}</span>
                        <span className="flex shrink-0 items-center gap-2">
                          <Badge tone={t.kind === "commitment" ? "accent" : "neutral"}>{t.kind === "commitment" ? "You promised" : "Waiting on them"}</Badge>
                          {t.dueAt && <span className="tabular font-mono text-xs text-muted-foreground">{dayTime(t.dueAt, tz)}</span>}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">Nothing open with {p.name.split(" ")[0]}.</p>
                )}
              </section>

              {detail.data!.notes.length > 0 && (
                <section>
                  <h3 className="mb-2 text-xs font-medium text-muted-foreground">Notes that mention them</h3>
                  <ul className="space-y-1.5 text-sm">
                    {detail.data!.notes.map((n) => (
                      <li key={n.id} className="flex items-center justify-between gap-3">
                        <span className="min-w-0 truncate">{n.title}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">{relative(n.createdAt)}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <section>
                <h3 className="mb-3 text-xs font-medium text-muted-foreground">Details</h3>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (form.name.trim()) save.mutate();
                  }}
                  className="grid gap-4"
                >
                  <PersonFields f={form} set={(patch) => setF({ ...form, ...patch })} />
                  <ErrorNote error={save.error ?? contact.error ?? archive.error} />
                  <div className="flex justify-end gap-2">
                    {f && (
                      <Button type="button" variant="ghost" onClick={() => setF(null)}>
                        Discard
                      </Button>
                    )}
                    <Button type="submit" variant="primary" loading={save.isPending} disabled={!f || !form.name.trim()}>
                      Save changes
                    </Button>
                  </div>
                </form>
              </section>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

// ---------- Upcoming meetings ----------

function MeetingRow({ m, tz, people, onOpen }: { m: UpcomingMeeting; tz: string; people: Map<string, Person>; onOpen: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const known = m.attendees.filter((a) => a.personId);
  const sent = m.brief && m.brief.offeredAt;
  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{m.summary ?? "Untitled meeting"}</p>
          <p className="tabular mt-0.5 font-mono text-xs text-muted-foreground">{dayTime(m.start, tz)}</p>
        </div>
        {sent ? <StatusDot tone="good">Brief sent</StatusDot> : m.brief ? <StatusDot tone="info">Preparing</StatusDot> : <StatusDot>Not yet</StatusDot>}
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {m.attendees.slice(0, 6).map((a, i) =>
          a.personId ? (
            <button key={i} onClick={() => onOpen(a.personId!)} className="rounded-md focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none">
              <Badge tone="accent">{people.get(a.personId)?.name ?? a.name ?? a.email}</Badge>
            </button>
          ) : (
            <Badge key={i} title={a.email ?? undefined}>
              {a.name ?? a.email}
            </Badge>
          ),
        )}
        {m.attendees.length > 6 && <Badge>+{m.attendees.length - 6}</Badge>}
      </div>
      {known.length === 0 && <p className="mt-1.5 text-xs text-muted-foreground">No one here is in your people list yet.</p>}
      {m.brief?.message && (
        <>
          <button onClick={() => setOpen((o) => !o)} className="mt-2 text-xs font-medium text-muted-foreground hover:text-foreground">
            {open ? "Hide brief" : "Show brief"}
          </button>
          {open && <p className="mt-1.5 rounded-md border bg-muted/40 px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap">{m.brief.message}</p>}
        </>
      )}
    </li>
  );
}

function UpcomingMeetingsCard({ tz, people, onOpen }: { tz: string; people: Map<string, Person>; onOpen: (id: string) => void }) {
  const q = useQuery({ queryKey: ["meetings-upcoming"], queryFn: () => api.get<UpcomingMeetings>("/api/meetings/upcoming"), refetchInterval: 120_000 });
  const d = q.data;
  return (
    <Card>
      <CardTitle
        icon={<CalendarClock />}
        description={
          d ? (d.prepMinutes > 0 ? `A brief arrives ${d.prepMinutes} min before each meeting with other people.` : "Meeting briefs are off (Settings).") : undefined
        }
      >
        Upcoming meetings
      </CardTitle>
      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : d && d.meetings.length ? (
        <ul className="divide-y divide-border/60">
          {d.meetings.map((m) => (
            <MeetingRow key={m.id} m={m} tz={tz} people={people} onOpen={onOpen} />
          ))}
        </ul>
      ) : (
        <Empty icon={<CalendarClock />}>No meetings with other people in the next 7 days. Invitees come from Google Calendar.</Empty>
      )}
    </Card>
  );
}

// ---------- Page ----------

type Filter = "all" | "overdue" | "cadence" | "archived";

export function People() {
  const qc = useQueryClient();
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api.get<SettingsResponse>("/api/settings") });
  const tz = settings.data?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { data, isLoading, error } = usePeople(filter === "archived");
  const importPeople = useMutation({
    mutationFn: () => api.post<{ created: Person[] }>("/api/people/import-from-promises"),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["people"] }),
  });
  const touch = useMutation({
    mutationFn: (id: string) => api.post(`/api/people/${id}/contact`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["people"] }),
  });

  const all = data ?? [];
  const active = all.filter((p) => !p.archivedAt);
  const byId = useMemo(() => new Map(all.map((p) => [p.id, p])), [all]);
  const overdue = active.filter((p) => (p.overdueDays ?? 0) > 0);
  const birthdaysSoon = active.filter((p) => p.nextBirthday && p.nextBirthday.inDays <= 14).sort((a, b) => a.nextBirthday!.inDays - b.nextBirthday!.inDays);
  const withCadence = active.filter((p) => p.cadenceDays);
  const q = query.trim().toLowerCase();
  const rows = (filter === "archived" ? all.filter((p) => p.archivedAt) : filter === "overdue" ? overdue : filter === "cadence" ? withCadence : active)
    .filter((p) => !q || [p.name, ...p.aliases, p.relationship ?? "", ...p.emails].some((s) => s.toLowerCase().includes(q)))
    .sort((a, b) => (b.overdueDays ?? -1e9) - (a.overdueDays ?? -1e9) || a.name.localeCompare(b.name));

  const cell = "min-w-0 px-5 py-4";
  const FILTERS: Array<{ id: Filter; label: string; count?: number }> = [
    { id: "all", label: "All", count: active.length },
    { id: "overdue", label: "Overdue", count: overdue.length },
    { id: "cadence", label: "With cadence", count: withCadence.length },
    { id: "archived", label: "Archived" },
  ];

  return (
    <>
      <PageHeader
        title="People"
        subtitle="Who you keep in touch with, birthdays, open promises, and briefs before meetings."
        actions={
          <>
            <Button variant="ghost" onClick={() => importPeople.mutate()} loading={importPeople.isPending} title="Add everyone named on your promises and follow-ups">
              <Download /> Import from promises
            </Button>
            <Button variant="primary" onClick={() => setAdding(true)}>
              <Plus /> Add person
            </Button>
          </>
        }
      />
      {importPeople.data && (
        <p className="-mt-3 mb-4 text-xs text-muted-foreground">
          {importPeople.data.created.length ? `Added ${importPeople.data.created.map((p) => p.name).join(", ")}.` : "Everyone on your promises is already here."}
        </p>
      )}
      <ErrorNote error={importPeople.error ?? touch.error} />

      <div className="mb-6 grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border shadow-xs lg:grid-cols-4 [&>*]:bg-card">
        <div className={cell}>
          <p className="text-xs font-medium text-muted-foreground">People</p>
          <p className="tabular mt-1 text-2xl font-semibold tracking-tight">{active.length}</p>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">{withCadence.length} with a cadence</p>
        </div>
        <div className={cell}>
          <p className="text-xs font-medium text-muted-foreground">Overdue</p>
          <p className={cn("tabular mt-1 text-2xl font-semibold tracking-tight", overdue.length > 0 && "text-danger")}>{overdue.length}</p>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">{overdue.length ? overdue.slice(0, 2).map((p) => p.name).join(", ") : "everyone's on track"}</p>
        </div>
        <div className={cell}>
          <p className="text-xs font-medium text-muted-foreground">Birthdays · 14 days</p>
          <p className="tabular mt-1 text-2xl font-semibold tracking-tight">{birthdaysSoon.length}</p>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {birthdaysSoon[0] ? `${birthdaysSoon[0].name} ${birthdaysSoon[0].nextBirthday!.inDays === 0 ? "today" : `in ${birthdaysSoon[0].nextBirthday!.inDays}d`}` : "none coming up"}
          </p>
        </div>
        <div className={cell}>
          <p className="text-xs font-medium text-muted-foreground">Open promises</p>
          <p className="tabular mt-1 text-2xl font-semibold tracking-tight">{active.reduce((n, p) => n + p.openPromises, 0)}</p>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">with people on this list</p>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="min-w-0 lg:col-span-2">
          <Card className="p-0">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
              <div className="flex items-center gap-1" role="tablist" aria-label="Filter people">
                {FILTERS.map((x) => (
                  <button
                    key={x.id}
                    role="tab"
                    aria-selected={filter === x.id}
                    onClick={() => setFilter(x.id)}
                    className={cn(
                      "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                      filter === x.id ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {x.label}
                    {x.count !== undefined && <span className="tabular text-muted-foreground">{x.count}</span>}
                  </button>
                ))}
              </div>
              <div className="relative w-full sm:w-56">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search people" className="h-8 pl-8" aria-label="Search people" />
              </div>
            </div>
            {isLoading ? (
              <Spinner />
            ) : error ? (
              <div className="p-4">
                <ErrorNote error={error} />
              </div>
            ) : rows.length === 0 ? (
              <Empty icon={<Users />} action={filter === "all" && !q ? <Button size="sm" variant="primary" onClick={() => setAdding(true)}><Plus /> Add person</Button> : undefined}>
                {filter === "all" && !q
                  ? 'No people yet. Add someone, import names from your promises, or tell Steward "keep in touch with Mom weekly".'
                  : "No one matches."}
              </Empty>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="pl-4">Name</TableHead>
                    <TableHead className="hidden md:table-cell">Cadence</TableHead>
                    <TableHead>Last contact</TableHead>
                    <TableHead className="hidden sm:table-cell">Birthday</TableHead>
                    <TableHead className="hidden text-right md:table-cell">Open</TableHead>
                    <TableHead className="w-10 pr-4">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((p) => {
                    const s = contactStatus(p);
                    const bday = birthdayLabel(p);
                    return (
                      <TableRow key={p.id} className="cursor-pointer" onClick={() => setOpenId(p.id)}>
                        <TableCell className="pl-4">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <Initials name={p.name} />
                            <div className="min-w-0">
                              <p className="truncate font-medium">{p.name}</p>
                              <p className="truncate text-xs text-muted-foreground">{p.relationship ?? (p.aliases.length ? `aka ${p.aliases.join(", ")}` : "—")}</p>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="hidden text-muted-foreground md:table-cell">{cadenceLabel(p.cadenceDays)}</TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-0.5">
                            <span className="text-[13px]">{p.lastContactAt ? since(p.lastContactAt) : <span className="text-muted-foreground">Never</span>}</span>
                            {p.cadenceDays ? <StatusDot tone={s.tone}>{s.label}</StatusDot> : null}
                          </div>
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">
                          {bday ? (
                            <span className="flex items-center gap-1.5 text-[13px]">
                              {bday}
                              {p.nextBirthday && p.nextBirthday.inDays <= 7 && <Badge tone="info">{p.nextBirthday.inDays === 0 ? "Today" : `in ${p.nextBirthday.inDays}d`}</Badge>}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell className="tabular hidden text-right md:table-cell">{p.openPromises || <span className="text-muted-foreground">0</span>}</TableCell>
                        <TableCell className="pr-4" onClick={(e) => e.stopPropagation()}>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <UIButton variant="ghost" size="icon-xs" aria-label={`Actions for ${p.name}`} className="text-muted-foreground">
                                <MoreHorizontal />
                              </UIButton>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem onClick={() => touch.mutate(p.id)}>
                                <Check /> Talked today
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onClick={() => setOpenId(p.id)}>Open details</DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </Card>
        </div>
        <div className="min-w-0 space-y-6">
          <UpcomingMeetingsCard tz={tz} people={byId} onOpen={setOpenId} />
        </div>
      </div>

      <AddPersonDialog open={adding} onOpenChange={setAdding} />
      <PersonSheet id={openId} tz={tz} onClose={() => setOpenId(null)} />
    </>
  );
}
