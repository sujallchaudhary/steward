import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { McpConnections } from "../components/McpConnections.tsx";
import {
  AlertTriangle,
  Bot,
  Brain,
  Calendar,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  ExternalLink,
  FileText,
  Gauge,
  Globe,
  Laptop,
  MessageCircle,
  Mic,
  MonitorPlay,
  RefreshCw,
  Smartphone,
  Sparkles,
  Unplug,
  XCircle,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge, Button, ErrorNote, Input, PageHeader, Spinner, StatusDot, type Tone, cn } from "../components/ui.tsx";
import { ConfigForm, SaveHint, SettingsCard } from "../components/ConfigForm.tsx";
import { EmbeddingModelPicker, VoiceModelPicker } from "../components/AiModelCatalog.tsx";
import { ChatModel } from "../components/ChatModel.tsx";
import { GoogleClientSettings, GooglePasteBox, GoogleSignInButton, YoutubePlaylist } from "../components/GoogleSignIn.tsx";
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

/** How the list is grouped (anything unknown lands in "Other"). */
const GROUPS: Array<{ title: string; description: string; ids: string[] }> = [
  { title: "Messaging", description: "Where Steward talks to you.", ids: ["telegram", "whatsapp"] },
  { title: "AI", description: "Models for chat, memory, voice notes and quick decisions.", ids: ["claude", "memory", "voice", "nace"] },
  { title: "Calendar & learning", description: "Your schedule and what you save to learn later.", ids: ["google", "youtube"] },
  { title: "Web research", description: "Search the web and read links from chat, and find learning recommendations.", ids: ["exa", "firecrawl"] },
  { title: "Devices & clients", description: "Activity tracking and apps that use Steward's tools.", ids: ["mac", "iphone", "mcp"] },
];

const STATUS: Record<Connector["status"], { tone: Tone; text: string }> = {
  connected: { tone: "good", text: "Connected" },
  disconnected: { tone: "neutral", text: "Not connected" },
  needs_setup: { tone: "warn", text: "Needs setup" },
  needs_reconnect: { tone: "bad", text: "Reconnect needed" },
  unavailable: { tone: "neutral", text: "Not configured" },
  coming_soon: { tone: "info", text: "Coming soon" },
};
const attention = (c: Connector) => c.status === "needs_setup" || c.status === "needs_reconnect";

/** "Exa (web search)" → name "Exa", note "web search". */
function splitName(name: string): { name: string; note?: string } {
  const m = /^(.*?)\s+\((.+)\)$/.exec(name);
  return m ? { name: m[1]!, note: m[2] } : { name };
}

function IconTile({ id, size = "md" }: { id: string; size?: "md" | "lg" }) {
  const Icon = ICONS[id] ?? Sparkles;
  return (
    <div className={cn("grid shrink-0 place-items-center rounded-md border bg-background text-foreground/80 shadow-xs", size === "lg" ? "size-10" : "size-9")}>
      <Icon className={size === "lg" ? "size-5" : "size-[18px]"} strokeWidth={1.75} />
    </div>
  );
}

function Code({ children, className }: { children: ReactNode; className?: string }) {
  return <code className={cn("rounded border bg-muted px-1 py-px font-mono text-[11.5px] text-foreground", className)}>{children}</code>;
}

/** A copyable command or token. */
function CopyBlock({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-1.5">
      {label && <p className="text-xs font-medium text-muted-foreground">{label}</p>}
      <div className="group relative rounded-md border bg-muted/50">
        <pre className="overflow-x-auto px-3 py-2.5 pr-11 font-mono text-[12px] leading-relaxed break-all whitespace-pre-wrap text-foreground">{value}</pre>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="absolute top-1.5 right-1.5 size-7 text-muted-foreground"
          aria-label={copied ? "Copied" : "Copy"}
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
        </Button>
      </div>
    </div>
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
  return (
    <SettingsCard
      title="Calendars"
      description="The calendars Steward reads when planning your day."
      bodyClassName="p-0"
      footer={
        <>
          <SaveHint saved={Boolean(save.data)} savedText={`Synced ${save.data?.events ?? 0} events.`}>
            {picked.length === 0 ? "Pick at least one calendar." : `${picked.length} selected`}
          </SaveHint>
          <Button size="sm" variant="primary" onClick={() => save.mutate()} loading={save.isPending} disabled={picked.length === 0}>
            Save selection
          </Button>
        </>
      }
    >
      {cals.isLoading ? (
        <Spinner className="py-6" />
      ) : (
        <ul className="divide-y border-t">
          {cals.data?.map((c) => {
            const id = c.primary ? "primary" : c.id;
            const htmlId = `gcal-${c.id}`;
            return (
              <li key={c.id} className="flex items-center gap-3 px-5 py-2.5">
                <Checkbox id={htmlId} checked={picked.includes(id)} onCheckedChange={(v) => setPicked(v === true ? [...picked, id] : picked.filter((x) => x !== id))} />
                <Label htmlFor={htmlId} className="min-w-0 flex-1 cursor-pointer truncate font-normal">
                  {c.summary}
                </Label>
                {c.primary && <Badge>Primary</Badge>}
              </li>
            );
          })}
        </ul>
      )}
      {(save.error ?? cals.error) ? (
        <div className="px-5 py-3">
          <ErrorNote error={save.error ?? cals.error} />
        </div>
      ) : null}
    </SettingsCard>
  );
}

const DEVICE_COPY = {
  mac: { title: "Macs", description: "Each Mac runs the tracking agent with its own token.", add: "Add Mac", empty: "No Macs yet." },
  ios: { title: "iPhones", description: "Shortcuts automations post events with a device token.", add: "Add iPhone", empty: "No iPhones yet." },
  mcp: { title: "Clients", description: "Claude Code, Claude Desktop or any MCP client, each with its own token.", add: "Create token", empty: "No clients yet." },
} as const;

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
  const copy = DEVICE_COPY[kind];
  return (
    <SettingsCard title={copy.title} description={copy.description} bodyClassName="p-0">
      {mine.length > 0 ? (
        <ul className="divide-y border-t">
          {mine.map((d) => (
            <li key={d.id} className="px-5 py-3">
              <div className="flex items-center gap-3">
                <span className="min-w-0 truncate text-sm font-medium">{d.name}</span>
                <StatusDot tone={d.status === "ok" ? "good" : d.status === "never" ? "warn" : "bad"}>{d.status === "never" ? "Waiting for first data" : d.status === "ok" ? "Healthy" : d.status}</StatusDot>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{d.lastSeenAt ? `Seen ${relative(d.lastSeenAt)}` : ""}</span>
                <Button size="sm" variant="danger" className="h-7 px-2 text-xs" onClick={() => revoke.mutate(d.id)} loading={revoke.isPending && revoke.variables === d.id}>
                  Revoke
                </Button>
              </div>
              {Object.keys(d.health.sources ?? {}).length > 0 && (
                <ul className="mt-2 space-y-1 border-l pl-3">
                  {Object.entries(d.health.sources ?? {}).map(([k, v]) => (
                    <li key={k} className="flex items-baseline gap-2 text-xs text-muted-foreground">
                      {v.status === "ok" ? <CheckCircle2 className="size-3 shrink-0 translate-y-0.5 text-success" /> : <AlertTriangle className="size-3 shrink-0 translate-y-0.5 text-warning" />}
                      <span className="font-medium text-foreground">{k}</span>
                      <span className="min-w-0">
                        {v.status}
                        {v.detail ? `: ${v.detail}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      ) : (
        !add.data && <p className="border-t px-5 py-4 text-[13px] text-muted-foreground">{copy.empty}</p>
      )}

      <div className="border-t bg-muted/30 px-5 py-4">
        {add.data ? (
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-medium">Token for {name}</p>
                <p className="text-xs text-muted-foreground">Copy it now. It's shown only once.</p>
              </div>
              <Button size="sm" onClick={() => add.reset()}>
                Done
              </Button>
            </div>
            <CopyBlock value={add.data.token} label="Token" />
            {kind === "mcp" ? (
              <>
                <CopyBlock label="Claude Code (terminal)" value={`claude mcp add --transport http steward ${add.data.endpoints.mcp} --header "Authorization: Bearer ${add.data.token}"`} />
                <CopyBlock
                  label="Claude Desktop (claude_desktop_config.json → mcpServers)"
                  value={JSON.stringify({ steward: { command: "npx", args: ["-y", "mcp-remote", add.data.endpoints.mcp, "--header", `Authorization: Bearer ${add.data.token}`] } }, null, 2)}
                />
                <p className="text-xs text-muted-foreground">
                  {scope === "read" ? "Read-only: it can look, not change." : "Read & write: it can add and update tasks, plans and learning (never your memory notes)."}
                </p>
              </>
            ) : kind === "mac" ? (
              <>
                <CopyBlock label="On your Mac, in the Steward repo" value={`npm run agent -- install --server ${server} --token ${add.data.token} --name "${name}"`} />
                <p className="text-xs text-muted-foreground">Needs ActivityWatch running. Optional: the screentime tool for iPhone data. See docs/TRACKING.md.</p>
              </>
            ) : (
              <div className="space-y-2 text-[13px]">
                <p>In each iPhone Shortcuts automation, use “Get Contents of URL”:</p>
                <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                  <li>
                    URL: <Code>{add.data.endpoints.event}</Code>
                  </li>
                  <li>
                    Method: POST · Header <Code>Authorization: Bearer {"<token above>"}</Code>
                  </li>
                  <li>
                    Body (JSON): <Code>{`{"event":"wake"}`}</Code>, <Code>{`{"event":"app_open","app":"Instagram"}`}</Code>, …
                  </li>
                </ul>
                <p className="text-xs text-muted-foreground">Step-by-step recipes: docs/TRACKING.md.</p>
              </div>
            )}
          </div>
        ) : (
          <form
            className="flex flex-col gap-2 sm:flex-row"
            onSubmit={(e) => {
              e.preventDefault();
              add.mutate();
            }}
          >
            <Input className="bg-background" value={name} onChange={(e) => setName(e.target.value)} aria-label="Device name" placeholder="Name" />
            {kind === "mcp" && (
              <Select value={scope} onValueChange={(v) => setScope(v as "read" | "full")}>
                <SelectTrigger className="w-full bg-background sm:w-40" aria-label="Access">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="read">Read-only</SelectItem>
                  <SelectItem value="full">Read & write</SelectItem>
                </SelectContent>
              </Select>
            )}
            <Button type="submit" variant="primary" loading={add.isPending}>
              {copy.add}
            </Button>
          </form>
        )}
        {(add.error ?? revoke.error) ? (
          <div className="mt-3">
            <ErrorNote error={add.error ?? revoke.error} />
          </div>
        ) : null}
      </div>
    </SettingsCard>
  );
}

/** Fields the catalog pickers (AiModelCatalog.tsx) edit, so the Configuration form leaves them out. */
const CATALOG_PICKED: Record<string, string[]> = { memory: ["provider", "model"], voice: ["provider", "model"] };

/** Which settings section each connector edits. */
const SECTION: Record<string, ConfigSection> = { telegram: "telegram", claude: "claude", memory: "embeddings", google: "google", nace: "nace", whatsapp: "whatsapp", voice: "voice", exa: "exa", firecrawl: "firecrawl" };

export function TelegramLink({ c }: { c: Connector }) {
  const qc = useQueryClient();
  const link = useMutation({ mutationFn: () => api.post<{ code: string; url: string | null; expiresInMin: number }>("/api/config/telegram/link") });
  const unlink = useMutation({ mutationFn: () => api.del("/api/config/telegram/link"), onSuccess: () => qc.invalidateQueries() });
  if (c.meta?.botState !== "running") return null;
  if (c.meta.chatLinked) {
    return (
      <SettingsCard title="Your chat" description="Steward answers only the chat linked here.">
        <div className="flex items-center justify-between gap-3">
          <StatusDot tone="good">Chat linked{c.meta.chatLockedByEnv ? " on the server" : ""}</StatusDot>
          {!c.meta.chatLockedByEnv && (
            <Button size="sm" variant="danger" onClick={() => unlink.mutate()} loading={unlink.isPending} title="Steward stops answering that chat until you link again">
              Unlink chat
            </Button>
          )}
        </div>
        {unlink.error ? <ErrorNote error={unlink.error} /> : null}
      </SettingsCard>
    );
  }
  return (
    <SettingsCard title="Link your chat" description="Steward only answers the Telegram chat you link here.">
      {link.data ? (
        <div className="space-y-3">
          {link.data.url && (
            <Button variant="primary" onClick={() => window.open(link.data!.url!, "_blank", "noopener")}>
              <ExternalLink className="size-3.5" /> Open Telegram and press Start
            </Button>
          )}
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            Or send <Code>/link {link.data.code}</Code> to your bot. The code works once, for {link.data.expiresInMin} minutes. This page updates when it's linked.
          </p>
        </div>
      ) : (
        <Button variant="primary" onClick={() => link.mutate()} loading={link.isPending}>
          <Bot className="size-4" /> Link Telegram
        </Button>
      )}
      {(link.error ?? unlink.error) ? (
        <div className="mt-3">
          <ErrorNote error={link.error ?? unlink.error} />
        </div>
      ) : null}
    </SettingsCard>
  );
}

export function WhatsAppLink({ initial }: { initial: WhatsAppStatus }) {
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
  const errors = (link.error ?? unlink.error) ? <ErrorNote error={link.error ?? unlink.error} /> : null;
  if (st.state === "open" || st.state === "connecting") {
    return (
      <SettingsCard title="Spare number" description="Steward runs as a linked device on a spare WhatsApp number.">
        <div className="flex items-center justify-between gap-3">
          <StatusDot tone={st.state === "open" ? "good" : "warn"}>
            {st.state === "open" ? `Linked${st.linkedNumber ? ` · +${st.linkedNumber}` : ""}` : "Connecting…"}
          </StatusDot>
          <Button size="sm" variant="danger" onClick={() => unlink.mutate()} loading={unlink.isPending} title="Logs Steward out of WhatsApp on the spare number">
            Unlink number
          </Button>
        </div>
        {errors && <div className="mt-3">{errors}</div>}
      </SettingsCard>
    );
  }
  return (
    <SettingsCard title="Link a spare number" description="Steward runs as a linked device on a spare WhatsApp number, like WhatsApp Web.">
      {st.state === "linking" ? (
        <div className="grid gap-5 sm:grid-cols-[1fr_auto]">
          <div>
            <p className="text-sm font-medium">On the phone with the spare number</p>
            <ol className="mt-2 list-decimal space-y-1 pl-4 text-[13px] text-muted-foreground">
              <li>Open WhatsApp → Settings → Linked devices → Link a device</li>
              <li>{st.pairingCode ? "Choose “Link with phone number instead” and enter this code:" : "Scan this code."}</li>
            </ol>
            <p className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
              <RefreshCw className="size-3 animate-spin [animation-duration:3s]" /> The code refreshes by itself. This window closes after 5 minutes.
            </p>
          </div>
          {st.pairingCode ? (
            <p className="self-center rounded-md border bg-muted/50 px-4 py-3 text-center font-mono text-2xl font-semibold tracking-[0.3em]">{st.pairingCode}</p>
          ) : st.qr ? (
            <img src={st.qr} alt="WhatsApp linking QR code" className="size-48 rounded-md border bg-white p-2" />
          ) : (
            <div className="grid size-48 place-items-center rounded-md border border-dashed text-xs text-muted-foreground">Getting a code…</div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <Label htmlFor="wa-use-phone" className="text-[13px]">
                Use a pairing code instead of a QR code
              </Label>
              <p className="mt-1 text-xs text-muted-foreground">Handy when the spare phone can't scan this screen.</p>
            </div>
            <Switch id="wa-use-phone" checked={usePhone} onCheckedChange={setUsePhone} />
          </div>
          {usePhone && <Input placeholder="Spare number with country code, e.g. +44 7700 900123" value={phone} onChange={(e) => setPhone(e.target.value)} aria-label="Spare number" />}
          <Button variant="primary" onClick={() => link.mutate()} loading={link.isPending}>
            <MessageCircle className="size-4" /> Link spare number
          </Button>
        </div>
      )}
      {errors && <div className="mt-3">{errors}</div>}
    </SettingsCard>
  );
}

export function ClaudeTest() {
  const test = useMutation({ mutationFn: () => api.post<{ ok: boolean; detail: string }>("/api/config/claude/test") });
  return (
    <>
      <Button size="sm" onClick={() => test.mutate()} loading={test.isPending} title="Sends one tiny request (a fraction of a cent)">
        Test connection
      </Button>
      {test.data && (
        <p className={cn("flex w-full items-start gap-1.5 text-xs", test.data.ok ? "text-success" : "text-danger")}>
          {test.data.ok ? <CheckCircle2 className="mt-px size-3.5 shrink-0" /> : <XCircle className="mt-px size-3.5 shrink-0" />}
          {test.data.detail}
        </p>
      )}
    </>
  );
}

/** Header actions in the connector sheet (sign-in, sync, test). */
function Actions({ c, onSync }: { c: Connector; onSync: () => void }) {
  const out: ReactNode[] = [];
  const sharedGoogle = c.meta?.clientKind === "shared";
  if (c.id === "youtube" && c.status === "needs_reconnect") out.push(<GoogleSignInButton key="yt" label="Reconnect Google" shared={sharedGoogle} />);
  if (c.id === "google" && (c.status === "disconnected" || c.status === "needs_reconnect"))
    out.push(<GoogleSignInButton key="g" label={c.status === "needs_reconnect" ? "Reconnect" : "Sign in with Google"} shared={sharedGoogle} />);
  if (c.id === "google" && c.status === "connected") {
    out.push(
      <Button key="sync" size="sm" onClick={onSync}>
        <RefreshCw className="size-3.5" /> Sync now
      </Button>,
    );
    if (!c.meta?.timeBlocking) out.push(<GoogleSignInButton key="tb" label="Enable time-blocking" write shared={sharedGoogle} variant="secondary" />);
  }
  if (c.id === "claude") out.push(<ClaudeTest key="test" />);
  return out.length ? <div className="flex flex-wrap items-center gap-2">{out}</div> : null;
}

/** The detail sheet for one connector: status, actions, linking flows, devices and its settings form. */
function ConnectorSheet({ c }: { c: Connector }) {
  const qc = useQueryClient();
  const section = SECTION[c.id];
  const st = STATUS[c.status];
  const { name, note } = splitName(c.name);
  const disconnect = useMutation({ mutationFn: () => api.del(`/api/connectors/${c.id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ["connectors"] }) });
  const sync = useMutation({ mutationFn: () => api.post<{ events: number }>("/api/connectors/google/sync"), onSuccess: () => qc.invalidateQueries() });
  const deviceKind = c.id === "mac" ? "mac" : c.id === "iphone" ? "ios" : c.id === "mcp" ? "mcp" : null;

  return (
    <>
      <SheetHeader className="gap-3 border-b px-6 py-5">
        <div className="flex items-center gap-3 pr-8">
          <IconTile id={c.id} size="lg" />
          <div className="min-w-0">
            <SheetTitle className="truncate text-base tracking-tight">{name}</SheetTitle>
            <div className="mt-0.5 flex items-center gap-2">
              <StatusDot tone={st.tone}>{st.text}</StatusDot>
              {note && <span className="text-xs text-muted-foreground">· {note}</span>}
            </div>
          </div>
        </div>
        <SheetDescription className="text-[13px] leading-relaxed">{c.detail}</SheetDescription>
        <Actions c={c} onSync={() => sync.mutate()} />
      </SheetHeader>

      <div className="flex-1 space-y-5 overflow-y-auto px-6 py-6">
        {(c.meta?.lastSyncAt || (c.id === "google" && c.meta?.timeBlocking) || sync.data) && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 rounded-lg border px-4 py-3 text-[13px]">
            {(c.meta?.lastSyncAt || sync.data) && (
              <>
                <dt className="text-muted-foreground">Last sync</dt>
                <dd className="text-foreground">
                  {sync.data ? `Just now · ${sync.data.events} events` : relative(c.meta!.lastSyncAt!)}
                </dd>
              </>
            )}
            {c.id === "google" && c.meta?.timeBlocking && (
              <>
                <dt className="text-muted-foreground">Time-blocking</dt>
                <dd className="text-foreground">On · focus blocks are added only after you approve them</dd>
              </>
            )}
          </dl>
        )}
        {c.meta?.lastError && (
          <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-danger/25 bg-danger/5 px-4 py-3 text-[13px]">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" />
            <div className="min-w-0">
              <p className="font-medium text-danger">Last error</p>
              <p className="mt-0.5 break-words text-muted-foreground">{c.meta.lastError}</p>
            </div>
          </div>
        )}
        <ErrorNote error={disconnect.error ?? sync.error} />

        {c.id === "telegram" && <TelegramLink c={c} />}
        {c.id === "whatsapp" && c.meta?.whatsapp && <WhatsAppLink initial={c.meta.whatsapp} />}
        {(c.id === "google" || c.id === "youtube") && <GooglePasteBox />}
        {c.id === "google" && c.status === "connected" && <GoogleCalendars selected={c.meta?.calendars ?? ["primary"]} />}
        {c.id === "youtube" && <YoutubePlaylist c={c} />}
        {c.id === "claude" && <ChatModel />}
        {c.id === "memory" && <EmbeddingModelPicker />}
        {c.id === "voice" && <VoiceModelPicker />}
        {deviceKind && <Devices kind={deviceKind} />}
        {c.id === "google" && (
          <GoogleClientSettings
            c={c}
            redirectUri={
              c.meta?.redirectUri && (
                <div className="px-1 pt-1">
                  <CopyBlock label="Authorised redirect URI for your OAuth client" value={c.meta.redirectUri} />
                </div>
              )
            }
          />
        )}
        {section && c.id !== "google" && (
          <div className="space-y-2">
            <ConfigForm section={section} title="Configuration" description="Keys and options for this connector. Stored encrypted on your server." omit={CATALOG_PICKED[c.id]} />
          </div>
        )}

        {c.id === "google" && c.status === "connected" && (
          <section className="flex items-center justify-between gap-4 rounded-lg border border-danger/25 px-5 py-4">
            <div className="min-w-0">
              <p className="text-sm font-medium">Disconnect Google Calendar</p>
              <p className="mt-0.5 text-xs text-muted-foreground">Steward stops reading your calendars. You can sign in again any time.</p>
            </div>
            <Button size="sm" variant="danger" onClick={() => disconnect.mutate()} loading={disconnect.isPending}>
              <Unplug className="size-3.5" /> Disconnect
            </Button>
          </section>
        )}
      </div>
    </>
  );
}

function actionLabel(c: Connector) {
  if (c.status === "coming_soon") return "Details";
  if (c.status === "connected") return "Manage";
  if (c.status === "needs_reconnect") return "Reconnect";
  if (c.status === "needs_setup") return "Set up";
  return "Connect";
}

function ConnectorRow({ c, onOpen }: { c: Connector; onOpen: () => void }) {
  const st = STATUS[c.status];
  const { name, note } = splitName(c.name);
  return (
    <li
      className="group flex cursor-pointer items-center gap-4 px-4 py-3.5 transition-colors hover:bg-muted/40"
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest("button")) onOpen();
      }}
    >
      <IconTile id={c.id} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{name}</span>
          {note && <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{note}</span>}
        </div>
        <p className="mt-0.5 truncate text-[13px] text-muted-foreground" title={c.detail}>
          {c.meta?.lastError ? <span className="text-danger">{c.meta.lastError}</span> : c.detail}
        </p>
      </div>
      <div className="hidden w-36 shrink-0 md:block">
        <StatusDot tone={st.tone}>{st.text}</StatusDot>
      </div>
      <Button size="sm" variant={attention(c) ? "primary" : "secondary"} onClick={onOpen} className="w-24 shrink-0" aria-label={`${actionLabel(c)} ${name}`}>
        {actionLabel(c)}
      </Button>
    </li>
  );
}

type Filter = "all" | "connected" | "attention";

export function Connectors() {
  const { data, isLoading, error } = useQuery({ queryKey: ["connectors"], queryFn: () => api.get<Connector[]>("/api/connectors") });
  const connected = useQueryParam("connected");
  const oauthError = useQueryParam("error");
  // ?open=<id> opens that connector's sheet (links from Get started and elsewhere).
  const openParam = useQueryParam("open");
  const [openId, setOpenId] = useState<string | null>(openParam);
  const [sheetOpen, setSheetOpen] = useState(Boolean(openParam));
  useEffect(() => {
    if (!openParam) return;
    setOpenId(openParam);
    setSheetOpen(true);
  }, [openParam]);
  const [filter, setFilter] = useState<Filter>("all");
  const open = data?.find((c) => c.id === openId) ?? null;

  const all = data ?? [];
  const counts = { all: all.length, connected: all.filter((c) => c.status === "connected").length, attention: all.filter(attention).length };
  const shown = all.filter((c) => (filter === "connected" ? c.status === "connected" : filter === "attention" ? attention(c) : true));
  const known = new Set(GROUPS.flatMap((g) => g.ids));
  const groups = [...GROUPS, { title: "Other", description: "", ids: all.filter((c) => !known.has(c.id)).map((c) => c.id) }]
    .map((g) => ({ ...g, items: g.ids.map((id) => shown.find((c) => c.id === id)).filter((c): c is Connector => Boolean(c)) }))
    .filter((g) => g.items.length > 0);

  return (
    <>
      <PageHeader title="Connectors" subtitle="The apps and services Steward can use. Credentials are encrypted on your server and apply without a restart." />
      {connected === "google" && (
        <div className="mb-5 flex items-center gap-2 rounded-lg border border-success/25 bg-success/5 px-4 py-2.5 text-sm">
          <CheckCircle2 className="size-4 text-success" /> Google Calendar connected.
        </div>
      )}
      {oauthError && (
        <div className="mb-5">
          <ErrorNote error={`Google sign-in was cancelled or failed (${oauthError}).`} />
        </div>
      )}
      {isLoading ? (
        <Spinner />
      ) : error ? (
        <ErrorNote error={error} />
      ) : (
        <>
          <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
            <Tabs value={filter} onValueChange={(v) => setFilter(v as Filter)}>
              <TabsList>
                <TabsTrigger value="all" className="px-3">
                  All <span className="tabular text-xs text-muted-foreground">{counts.all}</span>
                </TabsTrigger>
                <TabsTrigger value="connected" className="px-3">
                  Connected <span className="tabular text-xs text-muted-foreground">{counts.connected}</span>
                </TabsTrigger>
                <TabsTrigger value="attention" className="px-3">
                  Needs attention <span className={cn("tabular text-xs", counts.attention ? "text-warning" : "text-muted-foreground")}>{counts.attention}</span>
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          {groups.length === 0 ? (
            <div className="rounded-lg border border-dashed px-6 py-12 text-center text-[13px] text-muted-foreground">
              {filter === "attention" ? "Nothing needs attention. Everything you've set up is working." : "Nothing here yet."}
            </div>
          ) : (
            <div className="space-y-8">
              {groups.map((g) => (
                <section key={g.title}>
                  <div className="mb-2.5 flex items-baseline gap-3">
                    <h2 className="text-sm font-semibold tracking-tight">{g.title}</h2>
                    {g.description && <p className="hidden text-[13px] text-muted-foreground sm:block">{g.description}</p>}
                  </div>
                  <ul className="divide-y overflow-hidden rounded-lg border bg-card shadow-xs">
                    {g.items.map((c) => (
                      <ConnectorRow key={c.id} c={c} onOpen={() => {
                          setOpenId(c.id);
                          setSheetOpen(true);
                        }} />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </>
      )}

      <section className="mt-8">
        <McpConnections />
      </section>

      <Sheet open={sheetOpen && Boolean(open)} onOpenChange={setSheetOpen}>
        <SheetContent className="w-full gap-0 p-0 sm:max-w-xl" onOpenAutoFocus={(e) => e.preventDefault()}>{open && <ConnectorSheet key={open.id} c={open} />}</SheetContent>
      </Sheet>
    </>
  );
}
