import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  BarChart3,
  BookUser,
  Bot,
  Brain,
  CalendarCheck,
  CalendarRange,
  ChevronsUpDown,
  Clock,
  GraduationCap,
  Inbox,
  ListChecks,
  LogOut,
  MessageSquare,
  Monitor,
  Moon,
  Plug,
  Cpu,
  Rocket,
  Search,
  Settings,
  Sun,
  Target,
  Users,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator, CommandShortcut } from "@/components/ui/command";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Kbd } from "@/components/ui/kbd";
import { Separator } from "@/components/ui/separator";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type Theme, useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { type Problem, type SettingsResponse, type SetupStatus, api, modelsApi } from "../lib/api.ts";
import { type LiveStatus, useLiveUpdates } from "../lib/live.ts";
import { Link, navigate, usePath } from "../lib/router.tsx";
import { Monogram } from "./ui.tsx";
import { UpdateAvailableItem } from "./Updates.tsx";
import { useOpenTasks } from "./background/queries.ts";

type NavItem = { href: string; label: string; icon: typeof Clock };

/** Navigation grouped by intent rather than by data type. */
export const NAV_GROUPS: { label: string | null; items: NavItem[] }[] = [
  {
    label: null,
    items: [
      { href: "/", label: "Today", icon: CalendarCheck },
      { href: "/chat", label: "Chat", icon: MessageSquare },
      { href: "/inbox", label: "Inbox", icon: Inbox },
    ],
  },
  {
    label: "Plan",
    items: [
      { href: "/tasks", label: "Tasks", icon: ListChecks },
      { href: "/background", label: "Background", icon: Bot },
      { href: "/goals", label: "Goals", icon: Target },
      { href: "/people", label: "People", icon: Users },
      { href: "/review", label: "Weekly review", icon: CalendarRange },
    ],
  },
  {
    label: "Grow",
    items: [
      { href: "/learning", label: "Learning", icon: GraduationCap },
      { href: "/brain", label: "Second brain", icon: Brain },
      { href: "/memory", label: "Memory", icon: BookUser },
    ],
  },
  { label: "Track", items: [{ href: "/time", label: "Time", icon: Clock }] },
  {
    label: "Workspace",
    items: [
      { href: "/usage", label: "Usage & audit", icon: BarChart3 },
      { href: "/models", label: "Models", icon: Cpu },
      { href: "/connectors", label: "Connectors", icon: Plug },
      { href: "/settings", label: "Settings", icon: Settings },
    ],
  },
];
export const NAV: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

/** Pages that fill the viewport and manage their own scrolling. */
const FULL_HEIGHT = new Set(["/chat"]);
const isActive = (href: string, path: string) => (href === "/" ? path === "/" : path.startsWith(href));
/** Pages reached from banners and ⌘K rather than the sidebar. */
const EXTRA_PAGES: Record<string, NavItem> = { "/setup": { href: "/setup", label: "Get started", icon: Rocket } };
const pageOf = (path: string) => {
  if (EXTRA_PAGES[path]) return { group: null, item: EXTRA_PAGES[path] };
  for (const g of NAV_GROUPS) for (const i of g.items) if (isActive(i.href, path)) return { group: g.label, item: i };
  return { group: null, item: NAV[0]! };
};

/** Where to fix each kind of problem. */
const FIX_AT: Record<Problem["kind"], { href: string; label: string }> = {
  job: { href: "/usage", label: "Usage & audit" },
  telegram: { href: "/connectors", label: "Connectors" },
  whatsapp: { href: "/connectors", label: "Connectors" },
  google: { href: "/connectors", label: "Connectors" },
  budget: { href: "/settings", label: "Settings" },
  chatgpt: { href: "/models", label: "Models" },
};

/** Active failure alerts (job failing, channel down, Google revoked, spend cap). Each can be dismissed until it clears. */
function AlertsBanner() {
  const qc = useQueryClient();
  const { data: problems = [] } = useQuery({ queryKey: ["alerts"], queryFn: () => api.get<Problem[]>("/api/alerts"), refetchInterval: 60_000 });
  const dismiss = useMutation({
    mutationFn: (key: string) => api.post(`/api/alerts/${encodeURIComponent(key)}/dismiss`),
    onSettled: () => qc.invalidateQueries({ queryKey: ["alerts"] }),
  });
  if (!problems.length) return null;
  return (
    <div role="status" aria-live="polite" className="mb-6 space-y-2">
      {problems.map((p) => (
        <div key={p.key} className="flex items-start gap-3 rounded-lg border border-danger/25 bg-danger/5 px-4 py-3 text-sm">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-medium text-foreground">{p.title}</p>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              {p.detail}{" "}
              <Link href={FIX_AT[p.kind].href} className="font-medium text-foreground underline underline-offset-4">
                Open {FIX_AT[p.kind].label}
              </Link>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Since {new Date(p.since).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
              {p.notified ? " · you were messaged about this" : " · couldn't reach you on a chat app"}
            </p>
          </div>
          <Button variant="ghost" size="icon-sm" onClick={() => dismiss.mutate(p.key)} aria-label={`Dismiss: ${p.title}`} className="-mr-1 -mt-1 text-muted-foreground">
            <X />
          </Button>
        </div>
      ))}
    </div>
  );
}

const SETUP_SNOOZE = "steward.setup-snoozed";

/**
 * "Get started" banner on a fresh install: shown until the required steps are done or the user
 * finishes/dismisses setup. Without a working AI model it comes back each browser session, since
 * Steward can't do much without one.
 */
function SetupBanner({ path }: { path: string }) {
  const qc = useQueryClient();
  const [snoozed, setSnoozed] = useState(() => sessionStorage.getItem(SETUP_SNOOZE) === "1");
  const { data: s } = useQuery({ queryKey: ["setup"], queryFn: () => api.get<SetupStatus>("/api/setup"), staleTime: 30_000 });
  const finish = useMutation({ mutationFn: () => api.post<SetupStatus>("/api/setup/finish"), onSuccess: (d) => qc.setQueryData(["setup"], d) });
  if (!s || path === "/setup" || snoozed) return null;
  const aiReady = s.steps.find((x) => x.id === "ai")?.done ?? true;
  if (aiReady && (s.complete || s.finished)) return null;
  const left = s.steps.filter((x) => !x.done).length;
  const dismiss = () => {
    sessionStorage.setItem(SETUP_SNOOZE, "1");
    setSnoozed(true);
    if (!s.finished) finish.mutate();
  };
  return (
    <div role="status" className="mb-6 flex items-center gap-3 rounded-lg border bg-card px-4 py-3 text-sm shadow-xs">
      <span className="grid size-8 shrink-0 place-items-center rounded-md bg-brand-soft text-brand">
        <Rocket className="size-4" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">{aiReady ? "Finish setting up Steward" : "Connect an AI model to get started"}</p>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          {left} short step{left === 1 ? "" : "s"} left:{" "}
          {s.steps
            .filter((x) => !x.done)
            .map((x) => ({ profile: "your name", ai: "an AI model", chat: "a chat app" })[x.id])
            .join(", ")}
          .
        </p>
      </div>
      <Button size="sm" onClick={() => navigate("/setup")}>
        Get started
      </Button>
      <Button variant="ghost" size="icon-sm" onClick={dismiss} aria-label="Dismiss setup reminder" className="text-muted-foreground">
        <X />
      </Button>
    </div>
  );
}

const THEMES: { value: Theme; label: string; icon: typeof Sun }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

/** ⌘K: jump to any page, switch theme, sign out. */
function CommandPalette({ open, onOpenChange, onLogout }: { open: boolean; onOpenChange: (o: boolean) => void; onLogout: () => void }) {
  const { setTheme } = useTheme();
  const run = (fn: () => void) => {
    onOpenChange(false);
    fn();
  };
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title="Command menu" description="Go to a page or run a command">
      <CommandInput placeholder="Type a command or search…" />
      <CommandList>
        <CommandEmpty>No results.</CommandEmpty>
        <CommandGroup heading="Go to">
          {NAV.map((n) => (
            <CommandItem key={n.href} value={`go ${n.label}`} onSelect={() => run(() => navigate(n.href))}>
              <n.icon />
              {n.label}
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandSeparator />
        <CommandGroup heading="Preferences">
          <CommandItem value="get started setup onboarding" onSelect={() => run(() => navigate("/setup"))}>
            <Rocket />
            Get started
          </CommandItem>
          {THEMES.map((t) => (
            <CommandItem key={t.value} value={`theme ${t.label}`} onSelect={() => run(() => setTheme(t.value))}>
              <t.icon />
              {t.label} theme
            </CommandItem>
          ))}
          <CommandItem value="sign out log out" onSelect={() => run(onLogout)}>
            <LogOut />
            Sign out
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}

const LIVE_LABEL: Record<LiveStatus, { label: string; hint: string; dot: string }> = {
  live: { label: "Live", hint: "Changes appear instantly", dot: "bg-success" },
  connecting: { label: "Connecting", hint: "Opening the live connection…", dot: "bg-muted-foreground/40" },
  reconnecting: { label: "Reconnecting", hint: "Lost the live connection; trying again…", dot: "bg-warning" },
  polling: {
    label: "Polling",
    hint: "Live updates can't get through (a proxy may be buffering them), so the page refreshes every 20 seconds and keeps trying.",
    dot: "bg-info",
  },
};

function LiveIndicator({ status }: { status: LiveStatus }) {
  const s = LIVE_LABEL[status];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="hidden items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground sm:inline-flex">
          <span className={cn("size-1.5 rounded-full", s.dot)} />
          {s.label}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-64">{s.hint}</TooltipContent>
    </Tooltip>
  );
}

/** "Sujal Chaudhary" → "SC"; a single name → its first two letters. */
const initialsOf = (name: string) => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? parts[0]![0]! + parts[parts.length - 1]![0]! : (parts[0] ?? "").slice(0, 2)).toUpperCase();
};

function AppSidebar({ path, onLogout }: { path: string; onLogout: () => void }) {
  const { theme, setTheme } = useTheme();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: () => api.get<SettingsResponse>("/api/settings"), staleTime: 60_000 });
  const name = settings?.settings.displayName?.trim() || null;
  const initials = name ? initialsOf(name) : "?";
  const { data: inbox } = useQuery({
    queryKey: ["matters"],
    queryFn: () => api.get<Array<{ state: string }>>("/api/matters"),
    select: (m) => m.filter((x) => x.state === "offered" || x.state === "open").length,
    staleTime: 30_000,
  });
  const { data: openTasks } = useOpenTasks();
  // A dot on Models while a connection needs attention (key rejected, quota, …).
  const { data: modelsAttention } = useQuery({
    queryKey: ["models"],
    queryFn: modelsApi.view,
    select: (v) => v.connections.some((c) => c.status === "error" || c.status === "needs_key"),
    staleTime: 60_000,
    retry: false,
  });
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild>
              <Link href="/">
                <Monogram className="size-8" />
                <div className="grid flex-1 text-left leading-tight group-data-[collapsible=icon]:hidden">
                  <span className="truncate text-sm font-semibold">Steward</span>
                  <span className="truncate text-xs text-muted-foreground">Chief of staff</span>
                </div>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        {NAV_GROUPS.map((g, gi) => (
          <SidebarGroup key={gi} className={cn(gi > 0 && "pt-0")}>
            {g.label && <SidebarGroupLabel>{g.label}</SidebarGroupLabel>}
            <SidebarGroupContent>
              <SidebarMenu>
                {g.items.map((item) => (
                  <SidebarMenuItem key={item.href}>
                    <SidebarMenuButton asChild isActive={isActive(item.href, path)} tooltip={item.label}>
                      <Link href={item.href} aria-current={isActive(item.href, path) ? "page" : undefined}>
                        <item.icon />
                        <span>{item.label}</span>
                      </Link>
                    </SidebarMenuButton>
                    {item.href === "/inbox" && inbox ? <SidebarMenuBadge className="tabular">{inbox}</SidebarMenuBadge> : null}
                    {item.href === "/background" && openTasks?.length ? (
                      <SidebarMenuBadge className="tabular" aria-label={`${openTasks.length} running`}>
                        {openTasks.length}
                      </SidebarMenuBadge>
                    ) : null}
                    {item.href === "/models" && modelsAttention ? (
                      <SidebarMenuBadge aria-label="Needs attention">
                        <span className="size-1.5 rounded-full bg-danger" />
                      </SidebarMenuBadge>
                    ) : null}
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <UpdateAvailableItem />
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <SidebarMenuButton size="lg" className="data-[state=open]:bg-sidebar-accent" tooltip={name ?? "Account"}>
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary text-xs font-semibold text-primary-foreground">{initials}</span>
                  <div className="grid flex-1 text-left leading-tight group-data-[collapsible=icon]:hidden">
                    <span className="truncate text-sm font-medium">{name ?? "Add your name"}</span>
                    <span className="truncate text-xs text-muted-foreground">{name ? "Personal workspace" : "Settings → General"}</span>
                  </div>
                  <ChevronsUpDown className="ml-auto size-4 text-muted-foreground group-data-[collapsible=icon]:hidden" />
                </SidebarMenuButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start" className="w-(--radix-dropdown-menu-trigger-width) min-w-56">
                <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Theme</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={theme} onValueChange={(v) => setTheme(v as Theme)}>
                  {THEMES.map((t) => (
                    <DropdownMenuRadioItem key={t.value} value={t.value}>
                      <t.icon className="text-muted-foreground" />
                      {t.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => navigate("/settings")}>
                  <Settings />
                  Settings
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => navigate("/connectors")}>
                  <Plug />
                  Connectors
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onLogout}>
                  <LogOut />
                  Sign out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  const path = usePath();
  const live = useLiveUpdates();
  const [cmdOpen, setCmdOpen] = useState(false);
  const logout = useMutation({ mutationFn: () => api.post("/auth/logout"), onSuccess: () => window.location.assign("/") });
  const { group, item } = pageOf(path);
  const fullHeight = FULL_HEIGHT.has(path);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setCmdOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <SidebarProvider>
      <AppSidebar path={path} onLogout={() => logout.mutate()} />
      {/* Full-height pages (the chat) scroll inside themselves; the rest scroll the window. */}
      <SidebarInset className={cn("min-w-0", fullHeight && "h-svh overflow-hidden")}>
        <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center gap-2 border-b bg-background/85 px-4 backdrop-blur supports-[backdrop-filter]:bg-background/70">
          <SidebarTrigger className="-ml-1 text-muted-foreground" />
          <Separator orientation="vertical" className="mr-1 data-[orientation=vertical]:h-4" />
          <Breadcrumb>
            <BreadcrumbList>
              {group && (
                <>
                  <BreadcrumbItem className="hidden md:block">{group}</BreadcrumbItem>
                  <BreadcrumbSeparator className="hidden md:block" />
                </>
              )}
              <BreadcrumbItem>
                <BreadcrumbPage className="font-medium">{item.label}</BreadcrumbPage>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
          <div className="ml-auto flex items-center gap-1.5">
            <LiveIndicator status={live} />
            <Button variant="outline" size="sm" onClick={() => setCmdOpen(true)} className="h-8 w-9 justify-start gap-2 px-2 text-muted-foreground sm:w-56">
              <Search className="size-3.5" />
              <span className="hidden flex-1 text-left font-normal sm:inline">Search or jump to…</span>
              <Kbd className="hidden sm:inline-flex">⌘K</Kbd>
            </Button>
          </div>
        </header>
        {fullHeight ? (
          <div key={path} className="flex min-h-0 flex-1 animate-enter flex-col">
            {children}
          </div>
        ) : (
          <div key={path} className="mx-auto w-full max-w-7xl animate-enter px-4 py-6 md:px-8 md:py-8">
            <AlertsBanner />
            <SetupBanner path={path} />
            {children}
          </div>
        )}
      </SidebarInset>
      <CommandPalette open={cmdOpen} onOpenChange={setCmdOpen} onLogout={() => logout.mutate()} />
    </SidebarProvider>
  );
}

export function SignIn() {
  return (
    <div className="grid min-h-screen place-items-center bg-canvas px-6">
      <div className="w-full max-w-sm animate-enter rounded-xl border bg-card p-8 shadow-xs">
        <Monogram className="mb-6 size-10" />
        <h1 className="text-xl font-semibold tracking-tight">Sign in to Steward</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          Your dashboard is private. Send <code className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground">/login</code> to your
          Steward bot on Telegram or WhatsApp and open the one-time link it sends.
        </p>
        <Separator className="my-5" />
        <p className="text-[13px] font-medium text-foreground">Setting up for the first time?</p>
        <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">Open the sign-in link the installer printed. Need a new one? On the machine running Steward:</p>
        <dl className="mt-3 space-y-2 text-[13px]">
          <div>
            <dt className="text-xs text-muted-foreground">Installed with the one-line installer</dt>
            <dd className="mt-1">
              <code className="block rounded-md border bg-muted px-2.5 py-1.5 font-mono text-[12px] text-foreground">~/steward/steward login-link</code>
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Running from source</dt>
            <dd className="mt-1">
              <code className="block rounded-md border bg-muted px-2.5 py-1.5 font-mono text-[12px] text-foreground">npm run login-link</code>
            </dd>
          </div>
        </dl>
      </div>
    </div>
  );
}
