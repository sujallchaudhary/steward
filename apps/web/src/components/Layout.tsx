import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, BarChart3, BookUser, Brain, CalendarCheck, CalendarRange, Clock, GraduationCap, Inbox, ListChecks, LogOut, Moon, Plug, Settings, Sun, Target, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { type Problem, api } from "../lib/api.ts";
import { useLiveUpdates } from "../lib/live.ts";
import { Link, usePath } from "../lib/router.tsx";
import { Monogram, cn } from "./ui.tsx";

type NavItem = { href: string; label: string; icon: typeof Clock };

/** Navigation grouped by intent rather than by data type. */
export const NAV_GROUPS: { label: string | null; items: NavItem[] }[] = [
  { label: null, items: [{ href: "/", label: "Today", icon: CalendarCheck }] },
  {
    label: "Plan",
    items: [
      { href: "/tasks", label: "Tasks", icon: ListChecks },
      { href: "/goals", label: "Goals", icon: Target },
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
    label: "System",
    items: [
      { href: "/inbox", label: "Proactive inbox", icon: Inbox },
      { href: "/usage", label: "Usage & audit", icon: BarChart3 },
      { href: "/connectors", label: "Connectors", icon: Plug },
      { href: "/settings", label: "Settings", icon: Settings },
    ],
  },
];
export const NAV: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

function useTheme() {
  const [dark, setDark] = useState(() => {
    const saved = localStorage.getItem("theme");
    return saved ? saved === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  });
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    localStorage.setItem("theme", dark ? "dark" : "light");
  }, [dark]);
  return [dark, setDark] as const;
}

function NavLink({ href, label, icon: Icon, active }: { href: string; label: string; icon: typeof Clock; active: boolean }) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={cn(
        "group relative flex shrink-0 items-center gap-2.5 rounded-[10px] px-3 py-[7px] text-[13.5px] transition duration-150",
        active
          ? "bg-[var(--surface)] font-medium text-stone-900 shadow-[0_1px_2px_rgba(20,22,27,0.06)] ring-1 ring-[var(--hairline)] dark:bg-stone-800 dark:text-stone-50 dark:ring-white/5"
          : "text-stone-600 hover:bg-stone-100/80 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-100",
      )}
    >
      {active && <span className="absolute left-0 top-1/2 hidden h-4 w-[3px] -translate-y-1/2 rounded-r-full bg-accent md:block" />}
      <Icon className={cn("size-4", active ? "text-accent" : "text-stone-400 group-hover:text-stone-600 dark:group-hover:text-stone-300")} />
      {label}
    </Link>
  );
}

/** Where to fix each kind of problem. */
const FIX_AT: Record<Problem["kind"], { href: string; label: string }> = {
  job: { href: "/usage", label: "Usage & audit" },
  telegram: { href: "/connectors", label: "Connectors" },
  whatsapp: { href: "/connectors", label: "Connectors" },
  google: { href: "/connectors", label: "Connectors" },
  budget: { href: "/settings", label: "Settings" },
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
    <div role="status" aria-live="polite" className="mb-5 space-y-2">
      {problems.map((p) => (
        <div
          key={p.key}
          className="flex items-start gap-3 rounded-[14px] bg-red-50/80 px-4 py-3 text-sm text-red-900 ring-1 ring-inset ring-red-200/80 dark:bg-red-950/40 dark:text-red-200 dark:ring-red-900"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-medium">{p.title}</p>
            <p className="mt-0.5 text-[12.5px] opacity-90">
              {p.detail}{" "}
              <Link href={FIX_AT[p.kind].href} className="underline underline-offset-2">
                Open {FIX_AT[p.kind].label}
              </Link>
            </p>
            <p className="mt-1 text-[11px] opacity-70">
              Since {new Date(p.since).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
              {p.notified ? " · you were messaged about this" : " · couldn't reach you on a chat app"}
            </p>
          </div>
          <button
            onClick={() => dismiss.mutate(p.key)}
            className="rounded-md p-1 opacity-70 transition hover:bg-red-100 hover:opacity-100 dark:hover:bg-red-900/40"
            aria-label={`Dismiss: ${p.title}`}
          >
            <X className="size-4" />
          </button>
        </div>
      ))}
    </div>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  const path = usePath();
  const [dark, setDark] = useTheme();
  const live = useLiveUpdates();
  const logout = useMutation({ mutationFn: () => api.post("/auth/logout"), onSuccess: () => window.location.assign("/") });

  return (
    <div className="min-h-screen md:flex">
      <aside className="border-b border-[var(--hairline)] bg-stone-50/80 backdrop-blur md:sticky md:top-0 md:flex md:h-screen md:w-64 md:shrink-0 md:flex-col md:border-b-0 md:border-r dark:bg-[#0d0f13]/80">
        <div className="flex items-center gap-2.5 px-5 pb-3 pt-5">
          <Monogram />
          <span className="font-display text-[18px] font-semibold text-stone-900 dark:text-stone-50">Steward</span>
          <span
            className={cn("ml-auto flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium", live ? "text-emerald-700 dark:text-emerald-400" : "text-stone-400")}
            title={live ? "Live: changes appear instantly" : "Reconnecting…"}
          >
            <span className={cn("size-1.5 rounded-full", live ? "animate-pulse bg-emerald-500" : "bg-stone-300")} />
            {live ? "Live" : "Offline"}
          </span>
        </div>
        <nav className="flex gap-1 overflow-x-auto px-3 pb-3 md:flex-1 md:flex-col md:gap-0 md:overflow-y-auto md:pb-6">
          {NAV_GROUPS.map((g, gi) => (
            <div key={gi} className="flex gap-1 md:mt-4 md:flex-col md:gap-0.5 md:first:mt-1">
              {g.label && <p className="label hidden px-3 pb-1 md:block">{g.label}</p>}
              {g.items.map((item) => (
                <NavLink key={item.href} {...item} active={item.href === "/" ? path === "/" : path.startsWith(item.href)} />
              ))}
            </div>
          ))}
        </nav>
        <div className="hidden items-center gap-1 border-t border-[var(--hairline)] px-3 py-3 md:flex">
          <button onClick={() => setDark(!dark)} className="rounded-lg p-2 text-stone-500 transition hover:bg-stone-100 hover:text-stone-800 dark:hover:bg-white/5 dark:hover:text-stone-200" aria-label="Toggle theme">
            {dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
          <button onClick={() => logout.mutate()} className="rounded-lg p-2 text-stone-500 transition hover:bg-stone-100 hover:text-stone-800 dark:hover:bg-white/5 dark:hover:text-stone-200" aria-label="Sign out">
            <LogOut className="size-4" />
          </button>
          <span className="ml-auto pr-2 text-[11px] text-stone-400">Your chief of staff</span>
        </div>
      </aside>
      <main key={path} className="mx-auto w-full max-w-6xl animate-enter px-4 py-7 md:px-10 md:py-10">
        <AlertsBanner />
        {children}
      </main>
    </div>
  );
}

export function SignIn() {
  return (
    <div className="grid min-h-screen place-items-center px-6">
      <div className="max-w-sm animate-enter text-center">
        <Monogram className="mx-auto mb-6 size-14" />
        <h1 className="font-display text-[34px] font-medium text-stone-900 dark:text-stone-50">Steward</h1>
        <p className="mt-1 text-[13px] text-stone-500">Your calm chief of staff.</p>
        <p className="mt-6 text-sm leading-relaxed text-stone-600 dark:text-stone-400">
          Your dashboard is private. Send{" "}
          <code className="rounded-md bg-stone-100 px-1.5 py-0.5 text-[13px] text-stone-800 ring-1 ring-[var(--hairline)] dark:bg-stone-800 dark:text-stone-200">/login</code>{" "}
          to your Steward bot on Telegram and open the one-time link it sends.
        </p>
        <p className="mt-4 text-[12.5px] leading-relaxed text-stone-500">
          Setting up for the first time? Open the sign-in link printed in the server log, or run{" "}
          <code className="rounded-md bg-stone-100 px-1.5 py-0.5 text-[12px] text-stone-700 ring-1 ring-[var(--hairline)] dark:bg-stone-800 dark:text-stone-300">npm run login-link</code>{" "}
          on the server.
        </p>
      </div>
    </div>
  );
}
