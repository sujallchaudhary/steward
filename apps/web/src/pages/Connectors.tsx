import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Brain, Calendar, Code2, CheckCircle2, CircleDashed, ExternalLink, FileText, Gauge, Globe, Laptop, MessageCircle, Mic, RefreshCw, Settings2, Smartphone, MonitorPlay, Sparkles, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge, Button, Card, ErrorNote, Input, PageHeader, Select, Spinner } from "../components/ui.tsx";
import { ConfigForm } from "../components/ConfigForm.tsx";
import { ChatModel } from "../components/ChatModel.tsx";
import { type ConfigSection, type Connector, type Device, type WhatsAppStatus, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { useQueryParam } from "../lib/router.tsx";

const ICONS: Record<string, typeof Bot> = {
  telegram: Bot,
  mcp: Code2,
  claude: Sparkles,
  google: Calendar,
  nace: Gauge,
  exa: Globe,
  firecrawl: FileText,
  memory: Brain,
  whatsapp: MessageCircle,
  voice: Mic,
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

/** Which settings section each connector card edits. */
const SECTION: Record<string, ConfigSection> = { telegram: "telegram", claude: "claude", memory: "embeddings", google: "google", nace: "nace", whatsapp: "whatsapp", voice: "voice", exa: "exa", firecrawl: "firecrawl" };

function TelegramLink({ c }: { c: Connector }) {
  const qc = useQueryClient();
  const link = useMutation({ mutationFn: () => api.post<{ code: string; url: string | null; expiresInMin: number }>("/api/config/telegram/link") });
  const unlink = useMutation({ mutationFn: () => api.del("/api/config/telegram/link"), onSuccess: () => qc.invalidateQueries() });
  if (c.meta?.botState !== "running") return null;
  if (c.meta.chatLinked) {
    return c.meta.chatLockedByEnv ? null : (
      <Button size="sm" variant="ghost" onClick={() => unlink.mutate()} loading={unlink.isPending} title="Steward stops answering that chat until you link again">
        Unlink chat
      </Button>
    );
  }
  return (
    <div className="w-full">
      {link.data ? (
        <div className="space-y-2 rounded-xl bg-amber-50 p-3 text-sm ring-1 ring-inset ring-amber-200/70 dark:bg-amber-950/40 dark:ring-amber-900">
          {link.data.url && (
            <Button variant="primary" size="sm" onClick={() => window.open(link.data!.url!, "_blank", "noopener")}>
              <ExternalLink className="size-3.5" /> Open Telegram and press Start
            </Button>
          )}
          <p className="text-xs text-stone-600 dark:text-stone-400">
            Or send <code className="rounded bg-white px-1 py-0.5 dark:bg-stone-900">/link {link.data.code}</code> to your bot. The code works once, for {link.data.expiresInMin} minutes. This page updates when it's linked.
          </p>
        </div>
      ) : (
        <Button variant="primary" onClick={() => link.mutate()} loading={link.isPending}>
          <Bot className="size-4" /> Link Telegram
        </Button>
      )}
      <ErrorNote error={link.error ?? unlink.error} />
    </div>
  );
}

function WhatsAppLink({ initial }: { initial: WhatsAppStatus }) {
  const qc = useQueryClient();
  const [phone, setPhone] = useState("");
  const [usePhone, setUsePhone] = useState(false);
  const live = useQuery({
    queryKey: ["wa-status"],
    queryFn: () => api.get<WhatsAppStatus>("/api/config/whatsapp/status"),
    initialData: initial,
    // Poll while linking so the QR code refreshes and the card flips to "connected" when you scan.
    refetchInterval: (q) => (q.state.data?.state === "linking" || q.state.data?.state === "connecting" ? 2000 : false),
  });
  const st = live.data ?? initial;
  const link = useMutation({
    mutationFn: () => api.post<WhatsAppStatus>("/api/config/whatsapp/link", usePhone && phone.trim() ? { phone: phone.trim() } : {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["wa-status"] }),
  });
  const unlink = useMutation({ mutationFn: () => api.del("/api/config/whatsapp/link"), onSuccess: () => qc.invalidateQueries() });
  useEffect(() => {
    if (st.state === "open") void qc.invalidateQueries({ queryKey: ["connectors"] });
  }, [st.state, qc]);

  if (st.state === "off") return null;
  if (st.state === "open" || st.state === "connecting") {
    return (
      <Button size="sm" variant="ghost" onClick={() => unlink.mutate()} loading={unlink.isPending} title="Logs Steward out of WhatsApp on the spare number">
        Unlink number
      </Button>
    );
  }
  return (
    <div className="w-full space-y-3">
      {st.state === "linking" ? (
        <div className="rounded-xl bg-stone-50 p-4 text-sm ring-1 ring-inset ring-[var(--hairline)] dark:bg-stone-900/60">
          <p className="font-medium">On the phone with the spare number</p>
          <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-[13px] text-stone-600 dark:text-stone-400">
            <li>Open WhatsApp → Settings → Linked devices → Link a device</li>
            <li>{st.pairingCode ? "Choose “Link with phone number instead” and enter this code:" : "Scan this code:"}</li>
          </ol>
          {st.pairingCode ? (
            <p className="mt-3 font-mono text-2xl font-semibold tracking-[0.3em]">{st.pairingCode}</p>
          ) : st.qr ? (
            <img src={st.qr} alt="WhatsApp linking QR code" className="mt-3 size-56 rounded-lg bg-white p-2" />
          ) : (
            <p className="mt-3 text-xs text-stone-500">Getting a code from WhatsApp…</p>
          )}
          <p className="mt-2 text-[11.5px] text-stone-500">The code refreshes by itself. This window closes after 5 minutes.</p>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" onClick={() => link.mutate()} loading={link.isPending}>
              <MessageCircle className="size-4" /> Link spare number
            </Button>
            <label className="flex items-center gap-1.5 text-xs text-stone-500">
              <input type="checkbox" checked={usePhone} onChange={(e) => setUsePhone(e.target.checked)} /> use a pairing code instead of a QR code
            </label>
          </div>
          {usePhone && <Input placeholder="Spare number with country code, e.g. +44 7700 900123" value={phone} onChange={(e) => setPhone(e.target.value)} />}
        </>
      )}
      <ErrorNote error={link.error ?? unlink.error} />
    </div>
  );
}

function ClaudeTest() {
  const test = useMutation({ mutationFn: () => api.post<{ ok: boolean; detail: string }>("/api/config/claude/test") });
  return (
    <>
      <Button size="sm" onClick={() => test.mutate()} loading={test.isPending} title="Sends one tiny request (a fraction of a cent)">
        Test connection
      </Button>
      {test.data && <p className={test.data.ok ? "w-full text-xs text-emerald-700 dark:text-emerald-400" : "w-full text-xs text-red-600"}>{test.data.ok ? "✓ " : "✗ "}{test.data.detail}</p>}
    </>
  );
}

function ConnectorCard({ c }: { c: Connector }) {
  const qc = useQueryClient();
  const Icon = ICONS[c.id] ?? Sparkles;
  const [showCals, setShowCals] = useState(false);
  const section = SECTION[c.id];
  const needsAttention = c.status === "needs_setup" || c.status === "unavailable" || c.status === "needs_reconnect";
  const [showSettings, setShowSettings] = useState(needsAttention && !["nace", "exa", "firecrawl"].includes(c.id));
  const [showModel, setShowModel] = useState(false);
  const disconnect = useMutation({ mutationFn: () => api.del(`/api/connectors/${c.id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ["connectors"] }) });
  const sync = useMutation({ mutationFn: () => api.post<{ events: number }>("/api/connectors/google/sync"), onSuccess: () => qc.invalidateQueries() });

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
        {c.id === "telegram" && <TelegramLink c={c} />}
        {c.id === "claude" && <ClaudeTest />}
        {c.id === "claude" && (
          <Button size="sm" variant="ghost" onClick={() => setShowModel(!showModel)} aria-expanded={showModel}>
            <Sparkles className="size-3.5" /> {showModel ? "Hide chat model" : "Chat model"}
          </Button>
        )}
        {c.id === "whatsapp" && c.meta?.whatsapp && <WhatsAppLink initial={c.meta.whatsapp} />}
        {section && (
          <Button size="sm" variant="ghost" onClick={() => setShowSettings(!showSettings)} aria-expanded={showSettings}>
            <Settings2 className="size-3.5" /> {showSettings ? "Hide settings" : "Settings"}
          </Button>
        )}
      </div>
      {c.id === "claude" && showModel && <ChatModel />}
      {sync.data && <p className="mt-2 text-xs text-stone-500">Synced {sync.data.events} events.</p>}
      {showCals && c.id === "google" && <GoogleCalendars selected={c.meta?.calendars ?? ["primary"]} />}
      {(c.id === "mac" || c.id === "iphone" || c.id === "mcp") && <Devices kind={c.id === "mac" ? "mac" : c.id === "iphone" ? "ios" : "mcp"} />}
      {section && showSettings && (
        <>
          <ConfigForm section={section} />
          {c.id === "google" && c.meta?.redirectUri && (
            <p className="mt-2 text-[11.5px] text-stone-500">
              Authorised redirect URI for the OAuth client: <code className="break-all rounded bg-stone-100 px-1 py-0.5 dark:bg-stone-800">{c.meta.redirectUri}</code>
            </p>
          )}
        </>
      )}
      <ErrorNote error={disconnect.error ?? sync.error} />
    </Card>
  );
}

export function Connectors() {
  const { data, isLoading, error } = useQuery({ queryKey: ["connectors"], queryFn: () => api.get<Connector[]>("/api/connectors") });
  const connected = useQueryParam("connected");
  const oauthError = useQueryParam("error");
  return (
    <>
      <PageHeader title="Connectors" subtitle="The apps and services Steward can use, and their credentials. Everything is encrypted on your server and applies without a restart." />
      {connected === "google" && <p className="mb-4 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">Google Calendar connected.</p>}
      {oauthError && <ErrorNote error={`Google sign-in was cancelled or failed (${oauthError}).`} />}
      {isLoading ? <Spinner /> : error ? <ErrorNote error={error} /> : (
        <div className="grid gap-4 md:grid-cols-2">{data?.map((c) => <ConnectorCard key={c.id} c={c} />)}</div>
      )}
    </>
  );
}
