import { useMutation } from "@tanstack/react-query";
import { BarChart3, Brain, CalendarCheck, CalendarRange, Clock, GraduationCap, Inbox, ListChecks, LogOut, Moon, Plug, Settings, Sun, Target } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { api } from "../lib/api.ts";
import { useLiveUpdates } from "../lib/live.ts";
import { Link, usePath } from "../lib/router.tsx";
import { cn } from "./ui.tsx";

export const NAV = [
  { href: "/", label: "Today", icon: CalendarCheck },
  { href: "/tasks", label: "Tasks", icon: ListChecks },
  { href: "/goals", label: "Goals", icon: Target },
  { href: "/learning", label: "Learning", icon: GraduationCap },
  { href: "/time", label: "Time", icon: Clock },
  { href: "/review", label: "Weekly review", icon: CalendarRange },
  { href: "/brain", label: "Second brain", icon: Brain },
  { href: "/inbox", label: "Proactive inbox", icon: Inbox },
  { href: "/usage", label: "Usage & audit", icon: BarChart3 },
  { href: "/connectors", label: "Connectors", icon: Plug },
  { href: "/settings", label: "Settings", icon: Settings },
];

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

export function Layout({ children }: { children: ReactNode }) {
  const path = usePath();
  const [dark, setDark] = useTheme();
  const live = useLiveUpdates();
  const logout = useMutation({ mutationFn: () => api.post("/auth/logout"), onSuccess: () => window.location.assign("/") });

  return (
    <div className="min-h-screen md:flex">
      <aside className="border-b border-stone-200 bg-white/70 backdrop-blur md:sticky md:top-0 md:h-screen md:w-60 md:shrink-0 md:border-b-0 md:border-r dark:border-stone-800 dark:bg-[#161616]/80">
        <div className="flex items-center gap-2.5 px-5 py-4">
          <img src="/favicon.svg" alt="" className="size-7" />
          <span className="text-[15px] font-semibold tracking-tight">Steward</span>
          <span
            className={cn("ml-auto flex items-center gap-1.5 text-[11px]", live ? "text-emerald-600 dark:text-emerald-400" : "text-stone-400")}
            title={live ? "Live: updates appear instantly" : "Reconnecting…"}
          >
            <span className={cn("size-1.5 rounded-full", live ? "animate-pulse bg-emerald-500" : "bg-stone-300")} />
            {live ? "Live" : "Offline"}
          </span>
        </div>
        <nav className="flex gap-1 overflow-x-auto px-3 pb-3 md:flex-col md:overflow-visible">
          {NAV.map(({ href, label, icon: Icon }) => {
            const active = href === "/" ? path === "/" : path.startsWith(href);
            return (
              <Link
                key={href}
                href={href}
                className={cn(
                  "flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition",
                  active
                    ? "bg-stone-900 text-white dark:bg-stone-100 dark:text-stone-900"
                    : "text-stone-600 hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-stone-800",
                )}
              >
                <Icon className="size-4" />
                {label}
              </Link>
            );
          })}
        </nav>
        <div className="hidden gap-1 px-3 md:absolute md:bottom-4 md:flex">
          <button onClick={() => setDark(!dark)} className="rounded-lg p-2 text-stone-500 hover:bg-stone-100 dark:hover:bg-stone-800" aria-label="Toggle theme">
            {dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
          <button onClick={() => logout.mutate()} className="rounded-lg p-2 text-stone-500 hover:bg-stone-100 dark:hover:bg-stone-800" aria-label="Sign out">
            <LogOut className="size-4" />
          </button>
        </div>
      </aside>
      <main className="mx-auto w-full max-w-6xl px-4 py-6 md:px-8 md:py-8">{children}</main>
    </div>
  );
}

export function SignIn() {
  return (
    <div className="grid min-h-screen place-items-center px-6">
      <div className="max-w-sm text-center">
        <img src="/favicon.svg" alt="" className="mx-auto mb-5 size-12" />
        <h1 className="text-2xl font-semibold tracking-tight">Steward</h1>
        <p className="mt-3 text-sm text-stone-600 dark:text-stone-400">
          Your dashboard is private. Send <code className="rounded bg-stone-200 px-1.5 py-0.5 dark:bg-stone-800">/login</code> to your Steward bot on Telegram and open the one-time link it sends.
        </p>
      </div>
    </div>
  );
}
