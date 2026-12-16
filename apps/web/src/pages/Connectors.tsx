import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Calendar, Code2, CheckCircle2, CircleDashed, Gauge, Laptop, RefreshCw, Smartphone, MonitorPlay, Sparkles, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, ErrorNote, Input, PageHeader, Select, Spinner } from "../components/ui.tsx";
import { type Connector, type Device, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { useQueryParam } from "../lib/router.tsx";

const ICONS: Record<string, typeof Bot> = {
  telegram: Bot,
  mcp: Code2,
  claude: Sparkles,
  google: Calendar,
  nace: Gauge,
  mac: Laptop,
  iphone: Smartphone,
  youtube: MonitorPlay,
};

function StatusBadge({ s }: { s: Connector["status"] }) {
  const map = {
    connected: { tone: "good", text: "Connected", icon: CheckCircle2 },
    disconnected: { tone: "neutral", text: "Not connected", icon: CircleDashed },
    needs_setup: { tone: "warn", text: "Needs setup", icon: TriangleAlert },
    needs_reconnect: { tone: "bad", text: "Reconnect needed", icon: TriangleAlert },
    unavailable: { tone: "neutral", text: "Not configured", icon: CircleDashed },
    coming_soon: { tone: "info", text: "Coming soon", icon: CircleDashed },
  } as const;
  const m = map[s];
  return (
    <Badge tone={m.tone}>
      <m.icon className="size-3" />
      {m.text}
    </Badge>
  );
}

function GoogleCalendars({ selected }: { selected: string[] }) {
  const qc = useQueryClient();
  const cals = useQuery({ queryKey: ["gcals"], queryFn: () => api.get<Array<{ id: string; summary: string; primary: boolean }>>("/api/connectors/google/calendars") });
  const [picked, setPicked] = useState<string[]>(selected);
  const save = useMutation({
    mutationFn: () => api.put<{ events: number }>("/api/connectors/google/calendars", { ids: picked }),
    onSuccess: () => qc.invalidateQueries(),
  });
  if (cals.isLoading) return <Spinner />;
  return (
    <div className="mt-3 space-y-2 rounded-xl bg-stone-50 p-3 dark:bg-stone-900">
      <p className="text-xs font-medium text-stone-500">Calendars Steward reads</p>
      {cals.data?.map((c) => {
        const id = c.primary ? "primary" : c.id;
        return (
          <label key={c.id} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={picked.includes(id)} onChange={(e) => setPicked(e.target.checked ? [...picked, id] : picked.filter((x) => x !== id))} />
            {c.summary}
            {c.primary && <Badge>primary</Badge>}
          </label>
        );
      })}
      <Button size="sm" onClick={() => save.mutate()} loading={save.isPending} disabled={picked.length === 0}>Save selection</Button>
      {save.data && <span className="ml-2 text-xs text-stone-500">Synced {save.data.events} events</span>}
      <ErrorNote error={save.error ?? cals.error} />
    </div>
  );
}

function Devices({ kind }: { kind: "mac" | "ios" | "mcp" }) {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["devices"], queryFn: () => api.get<Device[]>("/api/devices") });
  const [name, setName] = useState(kind === "mac" ? "MacBook" : kind === "ios" ? "iPhone" : "Claude Code");
  const [scope, setScope] = useState<"read" | "full">("read");
  const add = useMutation({
    mutationFn: () => api.post<{ token: string; endpoints: { activity: string; event: string; mcp: string } }>("/api/devices", { name, kind, scope }),
    onSuccess: () => qc.invalidateQueries(),
  });
  const revoke = useMutation({ mutationFn: (id: string) => api.del(`/api/devices/${id}`), onSuccess: () => qc.invalidateQueries() });
  const mine = data?.filter((d) => d.kind === kind) ?? [];
  const server = window.location.origin;
  return (
    <div className="mt-3 space-y-3">
      {mine.map((d) => (
        <div key={d.id} className="rounded-xl bg-stone-50 p-3 text-sm dark:bg-stone-900">
          <div className="flex items-center gap-2">
            <span className="font-medium">{d.name}</span>
            <Badge tone={d.status === "ok" ? "good" : d.status === "never" ? "warn" : "bad"}>{d.status === "never" ? "waiting for first data" : d.status}</Badge>
            <span className="ml-auto text-xs text-stone-500">{d.lastSeenAt ? `seen ${relative(d.lastSeenAt)}` : ""}</span>
            <button className="text-xs text-red-600 hover:underline" onClick={() => revoke.mutate(d.id)}>Revoke</button>
          </div>
          {Object.entries(d.health.sources ?? {}).map(([k, v]) => (
            <p key={k} className="mt-1 text-xs text-stone-600 dark:text-stone-400">
              {v.status === "ok" ? "✓" : "⚠"} {k}: {v.status}{v.detail ? `: ${v.detail}` : ""}
            </p>
          ))}
        </div>
      ))}
      {add.data ? (
        <div className="space-y-2 rounded-xl bg-amber-50 p-3 text-sm dark:bg-amber-950/40">
          <p className="font-medium">Token for {name} (shown once):</p>
          <code className="block break-all rounded bg-white px-2 py-1 text-xs dark:bg-stone-900">{add.data.token}</code>
          {kind === "mcp" ? (
            <>
              <p>Claude Code (terminal):</p>
              <code className="block break-all rounded bg-white px-2 py-1 text-xs dark:bg-stone-900">
                claude mcp add --transport http steward {add.data.endpoints.mcp} --header "Authorization: Bearer {add.data.token}"
              </code>
              <p>Claude Desktop (claude_desktop_config.json → mcpServers):</p>
              <code className="block whitespace-pre break-all rounded bg-white px-2 py-1 text-xs dark:bg-stone-900">
                {JSON.stringify({ steward: { command: "npx", args: ["-y", "mcp-remote", add.data.endpoints.mcp, "--header", `Authorization: Bearer ${add.data.token}`] } }, null, 2)}
              </code>
              <p className="text-xs text-stone-600 dark:text-stone-400">
                {scope === "read" ? "Read-only: it can look, not change." : "Read & write: it can add and update tasks, plans and learning (never your memory notes)."}
              </p>
            </>
          ) : kind === "mac" ? (
            <>
              <p>On your Mac, in the Steward repo:</p>
              <code className="block break-all rounded bg-white px-2 py-1 text-xs dark:bg-stone-900">
                npm run agent -- install --server {server} --token {add.data.token} --name "{name}"
              </code>
              <p className="text-xs text-stone-600 dark:text-stone-400">Needs ActivityWatch running. Optional: the screentime tool for iPhone data. See docs/TRACKING.md.</p>
            </>
          ) : (
            <>
              <p>In each iPhone Shortcuts automation, use “Get Contents of URL”:</p>
              <ul className="list-disc pl-5 text-xs">
                <li>URL: <code>{add.data.endpoints.event}</code></li>
                <li>Method: POST · Header <code>Authorization: Bearer {"<token above>"}</code></li>
                <li>Body (JSON): <code>{`{"event":"wake"}`}</code>, <code>{`{"event":"app_open","app":"Instagram"}`}</code>, …</li>
              </ul>
              <p className="text-xs text-stone-600 dark:text-stone-400">Step-by-step recipes: docs/TRACKING.md.</p>
            </>
          )}
        </div>
      ) : (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            add.mutate();
          }}
        >
          <Input value={name} onChange={(e) => setName(e.target.value)} aria-label="Device name" />
          {kind === "mcp" && (
            <Select className="w-40" value={scope} onChange={(e) => setScope(e.target.value as "read" | "full")} aria-label="Access">
              <option value="read">Read-only</option>
              <option value="full">Read & write</option>
            </Select>
          )}
          <Button type="submit" loading={add.isPending}>Add {kind === "mac" ? "Mac" : kind === "ios" ? "iPhone" : "client"}</Button>
        </form>
      )}
      <ErrorNote error={add.error ?? revoke.error} />
    </div>
  );
}

function ConnectorCard({ c }: { c: Connector }) {
  const qc = useQueryClient();
  const Icon = ICONS[c.id] ?? Sparkles;
  const [naceKey, setNaceKey] = useState("");
  const [showCals, setShowCals] = useState(false);
  const disconnect = useMutation({ mutationFn: () => api.del(`/api/connectors/${c.id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ["connectors"] }) });
  const sync = useMutation({ mutationFn: () => api.post<{ events: number }>("/api/connectors/google/sync"), onSuccess: () => qc.invalidateQueries() });
  const saveNace = useMutation({
    mutationFn: () => api.put("/api/connectors/nace", { apiKey: naceKey.trim() }),
    onSuccess: () => {
      setNaceKey("");
      void qc.invalidateQueries({ queryKey: ["connectors"] });
    },
  });

  return (
    <Card className="flex flex-col">
      <div className="flex items-start gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-stone-100 dark:bg-stone-800">
          <Icon className="size-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium">{c.name}</h3>
            <StatusBadge s={c.status} />
          </div>
          <p className="mt-1 text-sm text-stone-600 dark:text-stone-400">{c.detail}</p>
          {c.meta?.lastSyncAt && <p className="mt-1 text-xs text-stone-500">Last sync {relative(c.meta.lastSyncAt)}</p>}
          {c.id === "google" && c.meta?.timeBlocking && <p className="mt-1 text-xs text-emerald-700 dark:text-emerald-400">Time-blocking on: focus blocks are added only after you approve them.</p>}
          {c.meta?.lastError && <p className="mt-1 text-xs text-red-600">Last error: {c.meta.lastError}</p>}
        </div>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        {c.id === "youtube" && c.status === "needs_reconnect" && (
          <Button variant="primary" onClick={() => window.location.assign("/connectors/google/start")}>
            <Calendar className="size-4" /> Reconnect Google
          </Button>
        )}
        {c.id === "google" && (c.status === "disconnected" || c.status === "needs_reconnect") && (
          <Button variant="primary" onClick={() => window.location.assign("/connectors/google/start")}>
            <Calendar className="size-4" /> {c.status === "needs_reconnect" ? "Reconnect" : "Sign in with Google"}
          </Button>
        )}
        {c.id === "google" && c.status === "connected" && (
          <>
            <Button size="sm" onClick={() => sync.mutate()} loading={sync.isPending}>
              <RefreshCw className="size-3.5" /> Sync now
            </Button>
            <Button size="sm" onClick={() => setShowCals(!showCals)}>Choose calendars</Button>
            {!c.meta?.timeBlocking && (
              <Button size="sm" onClick={() => window.location.assign("/connectors/google/start?write=1")} title="Lets Steward add focus blocks, only after you approve each request">
                Enable time-blocking
              </Button>
            )}
            <Button size="sm" variant="danger" onClick={() => disconnect.mutate()}>Disconnect</Button>
          </>
        )}
        {c.id === "nace" && c.status !== "connected" && (
          <form
            className="flex w-full gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              saveNace.mutate();
            }}
          >
            <Input type="password" placeholder="nace_sk_…" value={naceKey} onChange={(e) => setNaceKey(e.target.value)} autoComplete="off" />
            <Button variant="primary" type="submit" loading={saveNace.isPending} disabled={!naceKey.trim()}>Save</Button>
          </form>
        )}
        {c.id === "nace" && c.status === "connected" && (
          <Button size="sm" variant="danger" onClick={() => disconnect.mutate()}>Remove key</Button>
        )}
      </div>
      {sync.data && <p className="mt-2 text-xs text-stone-500">Synced {sync.data.events} events.</p>}
      {showCals && c.id === "google" && <GoogleCalendars selected={c.meta?.calendars ?? ["primary"]} />}
      {(c.id === "mac" || c.id === "iphone" || c.id === "mcp") && <Devices kind={c.id === "mac" ? "mac" : c.id === "iphone" ? "ios" : "mcp"} />}
      <ErrorNote error={disconnect.error ?? sync.error ?? saveNace.error} />
    </Card>
  );
}

export function Connectors() {
  const { data, isLoading, error } = useQuery({ queryKey: ["connectors"], queryFn: () => api.get<Connector[]>("/api/connectors") });
  const connected = useQueryParam("connected");
  const oauthError = useQueryParam("error");
  return (
    <>
      <PageHeader title="Connectors" subtitle="The apps and services Steward can use. Credentials are encrypted on your server; Steward only asks for read access." />
      {connected === "google" && <p className="mb-4 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">Google Calendar connected.</p>}
      {oauthError && <ErrorNote error={`Google sign-in was cancelled or failed (${oauthError}).`} />}
      {isLoading ? <Spinner /> : error ? <ErrorNote error={error} /> : (
        <div className="grid gap-4 md:grid-cols-2">{data?.map((c) => <ConnectorCard key={c.id} c={c} />)}</div>
      )}
    </>
  );
}
