/**
 * Connected apps (Steward as an MCP client): add another app's remote MCP server, test it, choose
 * which of its tools the chat may use, and whether it may change anything (always with approval).
 * Server: apps/server/src/apps-http.ts. Rendered on the Connectors page.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Blocks, ChevronRight, Lock, LogIn, LogOut, MoreHorizontal, Pencil, Plus, RefreshCw, ShieldCheck, Trash2, Zap } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button as UIButton } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, Select, Spinner, StatusDot, type Tone, cn } from "./ui.tsx";
import { type McpAuthKind, type McpConnectionInput, type McpConnectionPatch, type McpConnectionView, type McpConnectionsResponse, type McpToolView, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";

const KEY = ["mcp-connections"];

function useConnections() {
  return useQuery({ queryKey: KEY, queryFn: () => api.get<McpConnectionsResponse>("/api/mcp-connections") });
}

const STATUS: Record<McpConnectionView["status"], { tone: Tone; label: string }> = {
  ok: { tone: "good", label: "Connected" },
  error: { tone: "bad", label: "Error" },
  untested: { tone: "neutral", label: "Not tested" },
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The Connectors page section. */
export function McpConnections() {
  const q = useConnections();
  // Back from an app's sign-in page (/connectors/mcp/callback redirects here).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ok = params.get("app_connected");
    const err = params.get("app_error");
    if (!ok && !err) return;
    if (ok) toast.success(`${ok} is signed in and its tools are listed`);
    if (err) toast.error(err);
    params.delete("app_connected");
    params.delete("app_error");
    window.history.replaceState(null, "", `${window.location.pathname}${params.size ? `?${params}` : ""}`);
  }, []);
  const [adding, setAdding] = useState(false);
  const data = q.data;
  const cap = data?.settings.maxTools ?? 30;
  const overCap = data && !data.settings.deferredTools && data.exposedTools > cap;

  return (
    <Card>
      <CardTitle
        icon={<Blocks />}
        description="Let Steward use your other apps' MCP servers (Notion, Linear, GitHub…). Reading runs directly; any change waits for your OK."
        action={
          <Button size="sm" variant="primary" onClick={() => setAdding(true)}>
            <Plus /> Add app
          </Button>
        }
      >
        Connected apps
      </CardTitle>

      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : !data?.connections.length ? (
        <Empty icon={<Blocks />} action={<Button size="sm" onClick={() => setAdding(true)}><Plus /> Add your first app</Button>}>
          Paste the address of an app's remote MCP server (it usually ends in /mcp) and, if it needs one, a token. Steward lists its tools so you can choose what the chat may use.
        </Empty>
      ) : (
        <div className="divide-y rounded-md border">
          {data.connections.map((c) => (
            <ConnectionRow key={c.id} c={c} />
          ))}
        </div>
      )}

      {data && data.connections.length > 0 && (
        <ChatCap
          maxTools={cap}
          locked={data.settings.maxToolsLocked}
          deferred={data.settings.deferredTools}
          exposed={data.exposedTools}
          overCap={Boolean(overCap)}
        />
      )}

      <ConnectionDialog open={adding} onOpenChange={setAdding} />
    </Card>
  );
}

/** How many app tools the chat loads (prompt size), and what's left out. */
function ChatCap({ maxTools, locked, deferred, exposed, overCap }: { maxTools: number; locked: boolean; deferred: boolean; exposed: number; overCap: boolean }) {
  const qc = useQueryClient();
  const [value, setValue] = useState(String(maxTools));
  const save = useMutation({
    mutationFn: (n: number) => api.put("/api/mcp-connections/settings", { maxTools: n }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
      toast.success("Saved");
    },
    onError: (e) => toast.error(errText(e)),
  });
  const n = Number(value);
  const valid = Number.isInteger(n) && n >= 0 && n <= 100;
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-[13px] text-muted-foreground">
      <p className="min-w-0 max-w-xl">
        {deferred ? (
          <>All {exposed} app tools are available on demand (deferred tools are on).</>
        ) : (
          <>
            {Math.min(exposed, maxTools)} of {exposed} app tool{exposed === 1 ? "" : "s"} loaded in chat.
            {overCap && <span className="text-foreground"> The rest are left out; switch off tools you don't need, raise the limit, or turn on deferred tools.</span>}
          </>
        )}
      </p>
      {!deferred && (
        <div className="flex items-center gap-2">
          <Label htmlFor="mcp-max-tools" className="text-[13px] font-normal text-muted-foreground">
            Limit
          </Label>
          <Input id="mcp-max-tools" type="number" min={0} max={100} value={value} disabled={locked} onChange={(e) => setValue(e.target.value)} className="h-8 w-20 tabular" />
          <Button size="sm" disabled={locked || !valid || n === maxTools} loading={save.isPending} onClick={() => save.mutate(n)}>
            Save
          </Button>
          {locked && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Lock className="size-3.5" aria-label="Set by the server environment" />
              </TooltipTrigger>
              <TooltipContent>Set by STEWARD_MCP_MAX_TOOLS on the server</TooltipContent>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
}

function usePatch(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (p: McpConnectionPatch) => api.patch<McpConnectionView>(`/api/mcp-connections/${id}`, p),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
    onError: (e) => toast.error(errText(e)),
  });
}

/** Start the OAuth sign-in: the browser goes to the app's own sign-in page and comes back to Connectors. */
function useSignIn(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ url: string } | { connected: true; connection: McpConnectionView }>(`/api/mcp-connections/${id}/oauth/start`),
    onSuccess: (r) => {
      if ("url" in r) window.location.assign(r.url);
      else {
        qc.invalidateQueries({ queryKey: KEY });
        toast.success(`${r.connection.name} is signed in`);
      }
    },
    onError: (e) => toast.error(errText(e)),
  });
}

function ConnectionRow({ c }: { c: McpConnectionView }) {
  const qc = useQueryClient();
  const signIn = useSignIn(c.id);
  const signOut = useMutation({
    mutationFn: () => api.post<McpConnectionView>(`/api/mcp-connections/${c.id}/oauth/sign-out`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
      toast.success(`Signed out of ${c.name}`);
    },
    onError: (e) => toast.error(errText(e)),
  });
  const needsSignIn = c.authKind === "oauth" && !c.oauth?.signedIn;
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const patch = usePatch(c.id);
  const test = useMutation({
    mutationFn: () => api.post<McpConnectionView>(`/api/mcp-connections/${c.id}/test`),
    onSuccess: (v) => {
      qc.invalidateQueries({ queryKey: KEY });
      if (v.status === "ok") toast.success(`${v.name}: ${v.tools.length} tool${v.tools.length === 1 ? "" : "s"} found`);
      else toast.error(`${v.name}: ${v.lastError ?? "couldn't connect"}`);
    },
    onError: (e) => toast.error(errText(e)),
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/api/mcp-connections/${c.id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
      toast.success(`Removed ${c.name}`);
    },
    onError: (e) => toast.error(errText(e)),
  });

  const reads = c.tools.filter((t) => t.enabled && t.access === "read").length;
  const writes = c.tools.filter((t) => t.enabled && t.access === "write").length;
  const s = STATUS[c.status];

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className={cn("flex items-center gap-3 px-3 py-2.5", !c.enabled && "opacity-60")}>
        <CollapsibleTrigger asChild>
          <button type="button" className="group flex min-w-0 flex-1 items-center gap-3 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 rounded-sm">
            <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-medium text-foreground">{c.name}</span>
                <StatusDot tone={c.enabled ? s.tone : "neutral"}>{c.enabled ? s.label : "Off"}</StatusDot>
                {c.allowLocalNetwork && (
                  <Badge tone="warn">
                    <AlertTriangle /> Local network
                  </Badge>
                )}
              </div>
              <p className="truncate font-mono text-xs text-muted-foreground">{c.url}</p>
            </div>
          </button>
        </CollapsibleTrigger>
        {needsSignIn && (
          <Button size="sm" variant="primary" loading={signIn.isPending} onClick={() => signIn.mutate()}>
            {!signIn.isPending && <LogIn />} Sign in
          </Button>
        )}
        <div className="hidden shrink-0 items-center gap-1.5 sm:flex">
          <Badge>{reads} read</Badge>
          {c.allowWrites ? <Badge tone="accent">{writes} write · approval</Badge> : <Badge>Writes off</Badge>}
        </div>
        <Switch checked={c.enabled} onCheckedChange={(v) => patch.mutate({ enabled: v })} aria-label={`Use ${c.name}`} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <UIButton variant="ghost" size="icon-sm" aria-label={`${c.name} actions`}>
              <MoreHorizontal />
            </UIButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => test.mutate()}>
              <RefreshCw /> Test and refresh tools
            </DropdownMenuItem>
            {c.authKind === "oauth" && (
              <DropdownMenuItem onSelect={() => signIn.mutate()}>
                <LogIn /> {c.oauth?.signedIn ? "Sign in again" : "Sign in"}
              </DropdownMenuItem>
            )}
            {c.authKind === "oauth" && c.oauth?.signedIn && (
              <DropdownMenuItem onSelect={() => signOut.mutate()}>
                <LogOut /> Sign out
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => setEditing(true)}>
              <Pencil /> Edit connection
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(true)}>
              <Trash2 /> Remove
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <CollapsibleContent>
        <div className="space-y-4 border-t bg-muted/30 px-3 py-4 sm:pl-10">
          {c.status === "error" && c.lastError && <ErrorNote error={c.lastError} />}

          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-muted-foreground">
            {c.server?.name && (
              <span>
                Server <span className="text-foreground">{c.server.name}</span>
                {c.server.version && ` ${c.server.version}`}
              </span>
            )}
            <span>
              Auth{" "}
              {c.authKind === "none"
                ? "none"
                : c.authKind === "bearer"
                  ? "bearer token"
                  : c.authKind === "oauth"
                    ? c.oauth?.signedIn
                      ? `OAuth · signed in ${c.oauth.signedInAt ? relative(c.oauth.signedInAt) : ""}${c.oauth.clientId ? ` · client ${c.oauth.clientId}` : ""}`
                      : "OAuth · not signed in"
                    : `header ${c.authHeader ?? ""}`}
            </span>
            <span>Tools checked {c.toolsRefreshedAt ? relative(c.toolsRefreshedAt) : "never"}</span>
            <Button size="sm" variant="ghost" loading={test.isPending} onClick={() => test.mutate()}>
              {!test.isPending && <RefreshCw />} Test
            </Button>
          </div>

          <SettingRow
            id={`writes-${c.id}`}
            title="Allow changes"
            description="Offer this app's write tools to the chat. Each change is shown to you with its exact arguments and runs only after you approve."
            checked={c.allowWrites}
            onChange={(v) => patch.mutate({ allowWrites: v })}
          />

          <ToolTable c={c} />

          <SettingRow
            id={`events-${c.id}`}
            title="App events"
            description={c.events.supported ? "Turn this app's events into nudges." : c.events.reason}
            checked={c.events.subscriptions.length > 0}
            disabled={!c.events.supported}
            onChange={() => {}}
            badge={!c.events.supported ? <Badge>Not supported yet</Badge> : undefined}
          />
        </div>
      </CollapsibleContent>

      <ConnectionDialog open={editing} onOpenChange={setEditing} existing={c} />
      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {c.name}?</AlertDialogTitle>
            <AlertDialogDescription>Steward forgets this connection and its saved token. Pending approvals for it will fail if approved.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => remove.mutate()}>
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Collapsible>
  );
}

function SettingRow({
  id,
  title,
  description,
  checked,
  disabled,
  onChange,
  badge,
}: {
  id: string;
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
  badge?: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <Label htmlFor={id} className="gap-2">
          {title}
          {badge}
        </Label>
        <p className="mt-1 max-w-xl text-[13px] text-muted-foreground">{description}</p>
      </div>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  );
}

const HINT_LABEL: Record<McpToolView["hint"], string> = { read_only: "App says read-only", destructive: "App says destructive", none: "No hint from the app" };

function ToolTable({ c }: { c: McpConnectionView }) {
  const patch = usePatch(c.id);
  const disabled = new Set(c.tools.filter((t) => !t.enabled).map((t) => t.name));
  const markedRead = new Set(c.tools.filter((t) => t.markedRead).map((t) => t.name));
  const toggle = (set: Set<string>, name: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(name);
    else next.delete(name);
    return [...next];
  };

  if (!c.tools.length) {
    return <p className="text-[13px] text-muted-foreground">{c.status === "ok" ? "This server offers no tools." : "No tools yet. Test the connection to list them."}</p>;
  }
  return (
    <div>
      <p className="label mb-2">Tools</p>
      <div className="divide-y rounded-md border bg-card">
        {c.tools.map((t) => {
          const isWrite = t.access === "write";
          const hidden = isWrite && !c.allowWrites;
          return (
            <div key={t.name} className={cn("flex items-start gap-3 px-3 py-2", (!t.enabled || hidden) && "opacity-60")}>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs text-foreground">{t.name}</span>
                  {isWrite ? (
                    <Badge tone={t.hint === "destructive" ? "bad" : "warn"} title={HINT_LABEL[t.hint]}>
                      <Zap /> {t.hint === "destructive" ? "Destructive" : "Write"} · approval
                    </Badge>
                  ) : (
                    <Badge tone="good" title={t.markedRead ? "You marked it read-only" : HINT_LABEL[t.hint]}>
                      <ShieldCheck /> Read{t.markedRead && " (by you)"}
                    </Badge>
                  )}
                  {hidden && t.enabled && <span className="text-xs text-muted-foreground">hidden while changes are off</span>}
                </div>
                {t.description && <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{t.description}</p>}
                {(isWrite || t.markedRead) && t.hint !== "destructive" && (
                  <label className="mt-1.5 flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      size="sm"
                      checked={t.markedRead}
                      onCheckedChange={(v) => patch.mutate({ readTools: toggle(markedRead, t.name, v) })}
                      aria-label={`Treat ${t.name} as read-only`}
                    />
                    Only reads: run without asking
                  </label>
                )}
              </div>
              <Switch
                size="sm"
                checked={t.enabled}
                onCheckedChange={(v) => patch.mutate({ disabledTools: toggle(disabled, t.name, !v) })}
                aria-label={`Let the chat use ${t.name}`}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Add a connection, or edit one (the saved secret is kept unless a new one is typed). */
function ConnectionDialog({ open, onOpenChange, existing }: { open: boolean; onOpenChange: (v: boolean) => void; existing?: McpConnectionView }) {
  const qc = useQueryClient();
  const blank = { name: "", url: "", authKind: "oauth" as McpAuthKind, authHeader: "", secret: "", allowWrites: false, allowLocalNetwork: false, oauthClientId: "", oauthClientSecret: "", oauthScope: "" };
  const fromExisting = existing && {
    name: existing.name,
    url: existing.url,
    authKind: existing.authKind,
    authHeader: existing.authHeader ?? "",
    secret: "",
    allowWrites: existing.allowWrites,
    allowLocalNetwork: existing.allowLocalNetwork,
    oauthClientId: existing.oauth?.clientId ?? "",
    oauthClientSecret: "",
    oauthScope: existing.oauth?.scope ?? "",
  };
  const [f, setF] = useState(fromExisting ?? blank);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((p) => ({ ...p, [k]: v }));

  const save = useMutation({
    mutationFn: async () => {
      if (existing) {
        const p: McpConnectionPatch = { name: f.name, url: f.url, authKind: f.authKind, allowLocalNetwork: f.allowLocalNetwork };
        if (f.authKind === "header") p.authHeader = f.authHeader;
        if (f.secret && f.authKind !== "oauth") p.secret = f.secret;
        if (f.authKind === "oauth") {
          if (f.oauthClientId.trim() !== (existing.oauth?.clientId ?? "")) p.oauthClientId = f.oauthClientId.trim() || null;
          if (f.oauthClientSecret.trim()) p.oauthClientSecret = f.oauthClientSecret.trim();
          if (f.oauthScope.trim() !== (existing.oauth?.scope ?? "")) p.oauthScope = f.oauthScope.trim() || null;
        }
        return api.patch<McpConnectionView>(`/api/mcp-connections/${existing.id}`, p);
      }
      const body: McpConnectionInput = {
        name: f.name,
        url: f.url,
        authKind: f.authKind,
        ...(f.authKind === "header" && { authHeader: f.authHeader }),
        ...((f.authKind === "bearer" || f.authKind === "header") && { secret: f.secret }),
        ...(f.authKind === "oauth" && {
          oauthClientId: f.oauthClientId.trim() || null,
          oauthClientSecret: f.oauthClientSecret.trim() || null,
          oauthScope: f.oauthScope.trim() || null,
        }),
        allowWrites: f.allowWrites,
        allowLocalNetwork: f.allowLocalNetwork,
      };
      return api.post<McpConnectionView>("/api/mcp-connections", body);
    },
    onSuccess: async (v) => {
      qc.invalidateQueries({ queryKey: KEY });
      onOpenChange(false);
      if (!existing) setF(blank);
      // OAuth: go straight to the app's sign-in page.
      if (v.authKind === "oauth" && !v.oauth?.signedIn) {
        try {
          const r = await api.post<{ url: string } | { connected: true }>(`/api/mcp-connections/${v.id}/oauth/start`);
          if ("url" in r) window.location.assign(r.url);
          else toast.success(`${v.name} is signed in`);
        } catch (e) {
          toast.error(`${v.name} saved, but sign-in couldn't start: ${errText(e)}`);
        }
        return;
      }
      if (v.status === "ok") toast.success(`${v.name} connected: ${v.tools.length} tool${v.tools.length === 1 ? "" : "s"}`);
      else if (v.status === "error") toast.error(`${v.name} saved, but the test failed: ${v.lastError ?? "unknown error"}`);
      else toast.success(`${v.name} saved. Test it to list its tools.`);
    },
  });

  const needsSecret = (f.authKind === "bearer" || f.authKind === "header") && !(existing?.hasSecret && existing.authKind === f.authKind);
  const ready = f.name.trim() && f.url.trim() && (!needsSecret || f.secret.trim()) && (f.authKind !== "header" || f.authHeader.trim());

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        onOpenChange(v);
        if (v) setF(fromExisting ?? blank);
        save.reset();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{existing ? `Edit ${existing.name}` : "Add a connected app"}</DialogTitle>
          <DialogDescription>Any app with a remote MCP server (Streamable HTTP). Use OAuth for apps you sign in to (Notion, Linear…), or a token if the app gives you one.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) save.mutate();
          }}
        >
          <Field id="mcp-name" label="Name" hint="Shown in chat and in tool names, e.g. Notion">
            <Input id="mcp-name" value={f.name} maxLength={60} onChange={(e) => set("name", e.target.value)} placeholder="Notion" autoFocus />
          </Field>
          <Field id="mcp-url" label="Server URL">
            <Input id="mcp-url" value={f.url} onChange={(e) => set("url", e.target.value)} placeholder="https://mcp.example.com/mcp" className="font-mono text-[13px]" />
          </Field>
          <div className="grid gap-4 sm:grid-cols-[160px_1fr]">
            <Field id="mcp-auth" label="Authentication">
              <Select id="mcp-auth" value={f.authKind} onChange={(e) => set("authKind", e.target.value as McpAuthKind)}>
                <option value="oauth">OAuth sign-in</option>
                <option value="bearer">Bearer token</option>
                <option value="header">Custom header</option>
                <option value="none">None</option>
              </Select>
            </Field>
            {f.authKind === "header" && (
              <Field id="mcp-header" label="Header name">
                <Input id="mcp-header" value={f.authHeader} onChange={(e) => set("authHeader", e.target.value)} placeholder="X-API-Key" className="font-mono text-[13px]" />
              </Field>
            )}
          </div>
          {f.authKind === "oauth" && (
            <div className="grid gap-3 rounded-md border bg-muted/30 p-3">
              <p className="text-xs leading-relaxed text-muted-foreground">
                You'll sign in on the app's own page; Steward keeps the tokens encrypted on your server and renews them. Most apps register Steward automatically. If an app asks for a
                pre-registered client, create an OAuth app in its developer settings with the return address{" "}
                <code className="rounded border bg-background px-1 font-mono text-[11px] text-foreground">{`${window.location.origin}/connectors/mcp/callback`}</code> and enter it below.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field id="mcp-client-id" label="Client ID (optional)">
                  <Input id="mcp-client-id" value={f.oauthClientId} onChange={(e) => set("oauthClientId", e.target.value)} className="font-mono text-[13px]" placeholder="automatic" />
                </Field>
                <Field id="mcp-client-secret" label="Client secret (optional)" hint={existing?.oauth?.clientId ? "Leave empty to keep it." : undefined}>
                  <Input id="mcp-client-secret" type="password" autoComplete="off" value={f.oauthClientSecret} onChange={(e) => set("oauthClientSecret", e.target.value)} />
                </Field>
              </div>
              <Field id="mcp-scope" label="Scopes (optional)" hint="Space-separated, only if the app needs specific ones.">
                <Input id="mcp-scope" value={f.oauthScope} onChange={(e) => set("oauthScope", e.target.value)} className="font-mono text-[13px]" />
              </Field>
            </div>
          )}
          {(f.authKind === "bearer" || f.authKind === "header") && (
            <Field id="mcp-secret" label={f.authKind === "bearer" ? "Token" : "Header value"} hint={existing?.hasSecret ? "Saved. Leave empty to keep it." : "Stored encrypted; never shown again."}>
              <Input id="mcp-secret" type="password" autoComplete="off" value={f.secret} onChange={(e) => set("secret", e.target.value)} placeholder={existing?.hasSecret ? "••••••••" : ""} />
            </Field>
          )}
          {!existing && (
            <CheckRow id="mcp-writes" checked={f.allowWrites} onChange={(v) => set("allowWrites", v)} title="Allow changes" description="Write tools are offered to the chat; each one still needs your approval." />
          )}
          <CheckRow
            id="mcp-local"
            checked={f.allowLocalNetwork}
            onChange={(v) => set("allowLocalNetwork", v)}
            title="Server is on my own network"
            description="Skips the public-address check. Only for an MCP server you run yourself (home server, LAN); a wrong address could reach other devices on your network."
            warn
          />
          {save.error && <ErrorNote error={save.error} />}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!ready} loading={save.isPending}>
              {existing ? "Save" : f.authKind === "oauth" ? "Add and sign in" : "Add and test"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function CheckRow({ id, checked, onChange, title, description, warn }: { id: string; checked: boolean; onChange: (v: boolean) => void; title: string; description: string; warn?: boolean }) {
  return (
    <div className={cn("flex items-start justify-between gap-4 rounded-md border px-3 py-2.5", warn && checked && "border-warning/40 bg-warning/5")}>
      <div className="min-w-0">
        <Label htmlFor={id} className="gap-1.5">
          {warn && <AlertTriangle className="size-3.5 text-warning" />}
          {title}
        </Label>
        <p className="mt-1 text-xs text-muted-foreground">{description}</p>
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
    </div>
  );
}
