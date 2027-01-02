/**
 * Connected apps (Steward as an MCP client): add another app's remote MCP server, test it, set a
 * policy per tool (Auto / Always allow / Ask first / Off), and whether changes you ask for run
 * without asking. "Auto" calls go through the server's trust check (apps/server, brain/app-trust.ts).
 * Server: apps/server/src/apps-http.ts. Rendered on the Connectors page.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Blocks, ChevronRight, Lock, LogIn, LogOut, MoreHorizontal, Pencil, Plus, RefreshCw, Search, ShieldCheck, Trash2, Zap } from "lucide-react";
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
import { Select as UISelect, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Badge, Button, Card, CardTitle, Empty, ErrorNote, Input, Select, Spinner, StatusDot, type Tone, cn } from "./ui.tsx";
import { type McpAuthKind, type McpConnectionInput, type McpConnectionPatch, type McpConnectionView, type McpConnectionsResponse, type McpToolPolicy, type McpToolView, api } from "../lib/api.ts";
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

  return (
    <Card>
      <CardTitle
        icon={<Blocks />}
        description="Let Steward use your other apps' MCP servers (Notion, Linear, GitHub…). It calls their tools for you; each call is checked against what you asked, and anything you didn't ask for waits for your OK."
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
        <ChatCap maxTools={cap} locked={data.settings.maxToolsLocked} deferred={data.settings.deferredTools} reach={data.reach} />
      )}

      <ConnectionDialog open={adding} onOpenChange={setAdding} />
    </Card>
  );
}

/** How many app tools the chat loads as their own tools (prompt size); the rest are reached through search. */
function ChatCap({ maxTools, locked, deferred, reach }: { maxTools: number; locked: boolean; deferred: boolean; reach: McpConnectionsResponse["reach"] }) {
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
          <>
            All {reach.direct} app tool{reach.direct === 1 ? "" : "s"} load on demand (deferred tools are on)
            {reach.viaSearch > 0 && <>; {reach.viaSearch} with very large inputs are reached through search</>}.
          </>
        ) : (
          reach.direct === 0 ? (
            <>
              All <span className="text-foreground tabular">{reach.reachable}</span> app tool{reach.reachable === 1 ? "" : "s"} load on demand: Steward finds the one it needs with its app tool search, so they don&rsquo;t take up room in every message.
            </>
          ) : (
            <>
              <span className="text-foreground tabular">{reach.direct}</span> of {reach.reachable} app tool{reach.reachable === 1 ? "" : "s"} sent with every message
              {reach.viaSearch > 0 ? (
                <>
                  ; the other <span className="text-foreground tabular">{reach.viaSearch}</span> load on demand through the app tool search.
                </>
              ) : (
                "."
              )}
            </>
          )
        )}
      </p>
      {!deferred && (
        <div className="flex items-center gap-2">
          <Label htmlFor="mcp-max-tools" className="text-[13px] font-normal text-muted-foreground">
            Send with every message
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

  const usable = c.counts.total - c.counts.off;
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
          <Badge>
            {usable} tool{usable === 1 ? "" : "s"}
          </Badge>
          {c.allowWrites ? <Badge tone="accent">Runs changes you ask for</Badge> : <Badge>Changes need your OK</Badge>}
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
            title="Run changes I ask for without asking"
            description="On by default. Steward checks every call against your own words (and what it proposed, when you reply “yes, do it”), never against what apps return. Reads run; a change you asked for runs straight away, including the steps it needs in this app. Anything you didn’t ask for waits for your OK with the exact details. Turn off to approve every change."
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

const HINT_LABEL: Record<McpToolView["hint"], string> = { read_only: "The app says this only reads", destructive: "The app says this can delete or overwrite", none: "The app gives no hint" };

const POLICIES: Array<{ value: McpToolPolicy; label: string; help: string }> = [
  { value: "auto", label: "Auto", help: "Checked per call: reads run, changes only when you asked" },
  { value: "allow", label: "Always allow", help: "Runs without any check" },
  { value: "ask", label: "Ask first", help: "Always waits for your OK" },
  { value: "off", label: "Off", help: "Steward can't use it" },
];

function ToolTable({ c }: { c: McpConnectionView }) {
  const patch = usePatch(c.id);

  if (!c.tools.length) {
    return <p className="text-[13px] text-muted-foreground">{c.status === "ok" ? "This server offers no tools." : "No tools yet. Test the connection to list them."}</p>;
  }
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <p className="label">Tools</p>
        <p className="text-xs text-muted-foreground">
          {c.counts.direct} loaded in chat{c.counts.search > 0 && ` · ${c.counts.search} via search`}
          {c.counts.off > 0 && ` · ${c.counts.off} off`}
        </p>
      </div>
      <div className="divide-y rounded-md border bg-card">
        {c.tools.map((t) => (
          <div key={t.name} className={cn("flex items-start gap-3 px-3 py-2", t.policy === "off" && "opacity-60")}>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs text-foreground">{t.name}</span>
                {t.hint === "read_only" ? (
                  <Badge tone="good" title={HINT_LABEL[t.hint]}>
                    <ShieldCheck /> Read-only
                  </Badge>
                ) : t.hint === "destructive" ? (
                  <Badge tone="bad" title={HINT_LABEL[t.hint]}>
                    <Zap /> Destructive
                  </Badge>
                ) : null}
                {t.reach === "search" && (
                  <Badge title="Its inputs are too large to load in every chat, or it's past the chat's limit: Steward finds it with app tool search">
                    <Search /> Via search
                  </Badge>
                )}
              </div>
              {t.description && <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{t.description}</p>}
            </div>
            <UISelect value={t.policy} onValueChange={(v) => patch.mutate({ toolPolicies: { [t.name]: v as McpToolPolicy } })}>
              <SelectTrigger size="sm" className="w-36 shrink-0 text-xs" aria-label={`Policy for ${t.name}`}>
                <SelectValue>{POLICIES.find((p) => p.value === t.policy)?.label}</SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                {POLICIES.map((p) => (
                  <SelectItem key={p.value} value={p.value} className="text-xs">
                    <span className="flex flex-col">
                      <span>{p.label}</span>
                      <span className="text-[11px] text-muted-foreground">{p.help}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </UISelect>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Add a connection, or edit one (the saved secret is kept unless a new one is typed). */
function ConnectionDialog({ open, onOpenChange, existing }: { open: boolean; onOpenChange: (v: boolean) => void; existing?: McpConnectionView }) {
  const qc = useQueryClient();
  const blank = { name: "", url: "", authKind: "oauth" as McpAuthKind, authHeader: "", secret: "", allowWrites: true, allowLocalNetwork: false, oauthClientId: "", oauthClientSecret: "", oauthScope: "" };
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
          <DialogDescription>Any app with a remote MCP server (Streamable HTTP, or the older HTTP+SSE). Use OAuth for apps you sign in to (Notion, Linear…), or a token if the app gives you one.</DialogDescription>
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
            <CheckRow
              id="mcp-writes"
              checked={f.allowWrites}
              onChange={(v) => set("allowWrites", v)}
              title="Run changes I ask for without asking"
              description="Each call is checked against your own words. With this on, a change you clearly asked for runs straight away; anything else still waits for your OK."
            />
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
