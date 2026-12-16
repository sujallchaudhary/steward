import { clsx, type ClassValue } from "clsx";
import { Loader2 } from "lucide-react";
import type { ButtonHTMLAttributes, HTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import { twMerge } from "tailwind-merge";

export const cn = (...c: ClassValue[]) => twMerge(clsx(c));

type Variant = "primary" | "secondary" | "ghost" | "danger" | "brass" | "glass";
const variants: Record<Variant, string> = {
  primary:
    "bg-ink text-white shadow-[0_1px_0_rgba(255,255,255,0.08)_inset,0_1px_2px_rgba(20,22,27,0.2)] hover:bg-[#25335a] active:translate-y-px dark:bg-stone-100 dark:text-stone-900 dark:hover:bg-white",
  secondary:
    "bg-[var(--surface)] text-stone-800 ring-1 ring-[var(--hairline)] hover:bg-stone-50 hover:ring-stone-300 active:translate-y-px dark:text-stone-100 dark:hover:bg-stone-800",
  ghost: "text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-stone-800 dark:hover:text-stone-100",
  danger: "text-red-700 ring-1 ring-red-200 hover:bg-red-50 dark:text-red-300 dark:ring-red-900 dark:hover:bg-red-950",
  /** For use on ink surfaces (the Today briefing). */
  brass: "bg-[#D09E45] text-[#1b1406] shadow-[0_1px_0_rgba(255,255,255,0.25)_inset] hover:bg-[#dcae5c] active:translate-y-px",
  glass: "bg-white/10 text-white ring-1 ring-inset ring-white/15 hover:bg-white/15 active:translate-y-px",
};

export function Button({
  variant = "secondary",
  size = "md",
  loading,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md"; loading?: boolean }) {
  return (
    <button
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] font-medium transition duration-150 ease-[var(--ease-calm)] disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        size === "sm" ? "h-8 px-2.5 text-xs" : "h-9 px-3.5 text-sm",
        variants[variant],
        className,
      )}
      disabled={loading || rest.disabled}
      {...rest}
    >
      {loading && <Loader2 className="size-3.5 animate-spin" />}
      {children}
    </button>
  );
}

export function Card({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-[var(--radius-card)] bg-[var(--surface)] p-5 shadow-[var(--shadow-card)] ring-1 ring-[var(--hairline)] dark:shadow-none",
        className,
      )}
      {...rest}
    />
  );
}

export function CardTitle({ icon, children, action }: { icon?: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-4 flex items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 text-[13px] font-semibold tracking-[-0.005em] text-stone-800 dark:text-stone-100">
        {icon}
        {children}
      </h2>
      {action}
    </div>
  );
}

const tones = {
  neutral: "bg-stone-100 text-stone-600 ring-1 ring-inset ring-stone-200/70 dark:bg-stone-800 dark:text-stone-300 dark:ring-white/5",
  accent: "bg-accent-soft text-amber-800 ring-1 ring-inset ring-amber-200/80 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-900",
  good: "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  warn: "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  bad: "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-300",
  info: "bg-sky-50 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
};
export function Badge({ tone = "neutral", className, ...rest }: HTMLAttributes<HTMLSpanElement> & { tone?: keyof typeof tones }) {
  return <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium", tones[tone], className)} {...rest} />;
}

const field =
  "w-full rounded-[10px] bg-[var(--surface)] px-3 py-2 text-sm ring-1 ring-[var(--hairline)] transition placeholder:text-stone-400 hover:ring-stone-300 focus:outline-none focus:ring-2 focus:ring-accent/70 dark:bg-stone-900 dark:hover:ring-stone-700";
export const Input = ({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) => <input className={cn(field, "h-9", className)} {...rest} />;
export const Textarea = ({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) => (
  <textarea className={cn(field, className)} {...rest} />
);
export const Select = ({ className, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) => <select className={cn(field, "h-9", className)} {...rest} />;

export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-7 text-center text-[13px] leading-relaxed text-stone-500 dark:text-stone-400">{children}</p>;
}

export function Spinner() {
  return (
    <div className="flex justify-center py-10 text-stone-400">
      <Loader2 className="size-5 animate-spin" />
    </div>
  );
}

export function PageHeader({ title, subtitle, actions, eyebrow }: { title: string; subtitle?: ReactNode; actions?: ReactNode; eyebrow?: string }) {
  return (
    <div className="mb-7 flex flex-wrap items-end justify-between gap-4">
      <div className="max-w-2xl">
        {eyebrow && <p className="label mb-1.5">{eyebrow}</p>}
        <h1 className="font-display text-[30px] font-medium leading-tight text-stone-900 dark:text-stone-50">{title}</h1>
        {subtitle && <p className="mt-1.5 text-[13.5px] leading-relaxed text-stone-500 dark:text-stone-400">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** The Steward monogram: a brass S ribbon with a key bow, on ink. */
export function Monogram({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={cn("size-7 shrink-0", className)} aria-hidden>
      <rect width="64" height="64" rx="16" fill="#1E2A44" />
      <circle cx="23" cy="18.5" r="4.6" fill="none" stroke="#D09E45" strokeWidth="3.4" />
      <path d="M27.4 20.6c2.4-1.2 4.9-1.6 7.6-1.6 5.6 0 9 2.8 9 6.6 0 9.6-21.6 5.6-21.6 15.4 0 4.4 3.9 7.4 10.2 7.4 3.6 0 6.7-.9 9.2-2.6" fill="none" stroke="#D09E45" strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M41.8 45.8v4.6M37.6 47.6v3.2" stroke="#D09E45" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-300">{error instanceof Error ? error.message : String(error)}</p>;
}
