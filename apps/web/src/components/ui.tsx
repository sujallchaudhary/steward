/**
 * Steward's app-level kit, built on shadcn/ui (components/ui/*). Pages import these for the common
 * patterns (page header, section card, status badge, empty state); reach for the shadcn primitives
 * directly (Dialog, DropdownMenu, Table, Tabs…) for everything else.
 */
import { type ButtonHTMLAttributes, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes, forwardRef } from "react";
import { AlertCircle } from "lucide-react";
import { Button as UIButton } from "@/components/ui/button";
import { Spinner as UISpinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

export { cn };

type Variant = "primary" | "secondary" | "outline" | "ghost" | "danger" | "brass" | "glass";
const VARIANT: Record<Variant, "default" | "outline" | "ghost" | "secondary" | "destructive"> = {
  primary: "default",
  secondary: "outline",
  outline: "outline",
  ghost: "ghost",
  danger: "outline",
  brass: "default",
  glass: "secondary",
};

/** Button with a loading state. variant: primary (solid) · secondary/outline · ghost · danger. */
export function Button({
  variant = "secondary",
  size = "md",
  loading,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" | "icon"; loading?: boolean }) {
  return (
    <UIButton
      variant={VARIANT[variant]}
      size={size === "sm" ? "sm" : size === "icon" ? "icon-sm" : "default"}
      className={cn(variant === "danger" && "text-destructive hover:bg-destructive/5 hover:text-destructive", className)}
      disabled={loading || rest.disabled}
      {...rest}
    >
      {loading && <UISpinner className="size-3.5" />}
      {children}
    </UIButton>
  );
}

/** A bordered section panel. */
export function Card({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("rounded-lg border bg-card p-5 text-card-foreground shadow-xs", className)} {...rest} />;
}

/** Section heading inside a Card: title (with an optional muted icon) and actions on the right. */
export function CardTitle({ icon, children, action, description }: { icon?: ReactNode; children: ReactNode; action?: ReactNode; description?: ReactNode }) {
  return (
    <div className="mb-4 flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight text-foreground [&_svg]:size-4 [&_svg]:text-muted-foreground">
          {icon}
          {children}
        </h2>
        {description && <p className="mt-0.5 text-[13px] text-muted-foreground">{description}</p>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-1.5">{action}</div>}
    </div>
  );
}

const TONES = {
  neutral: "bg-secondary text-secondary-foreground border-border",
  accent: "bg-brand-soft text-brand border-transparent",
  good: "bg-success/10 text-success border-success/20",
  warn: "bg-warning/10 text-[color-mix(in_oklab,var(--warning)_75%,var(--foreground))] border-warning/25",
  bad: "bg-danger/10 text-danger border-danger/20",
  info: "bg-info/10 text-info border-info/20",
};
export type Tone = keyof typeof TONES;
/** Small status label. */
export function Badge({ tone = "neutral", className, ...rest }: HTMLAttributes<HTMLSpanElement> & { tone?: Tone }) {
  return (
    <span
      className={cn("inline-flex h-5 shrink-0 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium whitespace-nowrap [&_svg]:size-3", TONES[tone], className)}
      {...rest}
    />
  );
}
/** A dot + label status (for lists and tables). */
export function StatusDot({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  const dot = { neutral: "bg-muted-foreground/50", accent: "bg-brand", good: "bg-success", warn: "bg-warning", bad: "bg-danger", info: "bg-info" }[tone];
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <span className={cn("size-1.5 rounded-full", dot)} />
      {children}
    </span>
  );
}

const FIELD =
  "w-full min-w-0 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30";
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(({ className, ...rest }, ref) => (
  <input ref={ref} className={cn(FIELD, "h-9 py-1", className)} {...rest} />
));
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(({ className, ...rest }, ref) => (
  <textarea ref={ref} className={cn(FIELD, "min-h-16 py-2", className)} {...rest} />
));
/** Native select styled like the inputs (keyboard-friendly, works with <option> children). */
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(({ className, ...rest }, ref) => (
  <select ref={ref} className={cn(FIELD, "h-9 cursor-pointer appearance-none bg-[length:16px] bg-[right_0.5rem_center] bg-no-repeat pr-8", SELECT_CHEVRON, className)} {...rest} />
));
const SELECT_CHEVRON =
  "bg-[url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2371717a' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")]";

/** Quiet empty state. */
export function Empty({ children, icon, action }: { children: ReactNode; icon?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center">
      {icon && <div className="mb-1 flex size-9 items-center justify-center rounded-md border bg-muted/50 text-muted-foreground [&_svg]:size-4">{icon}</div>}
      <p className="max-w-sm text-[13px] leading-relaxed text-muted-foreground">{children}</p>
      {action}
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <div className={cn("flex justify-center py-10 text-muted-foreground", className)}>
      <UISpinner className="size-5" />
    </div>
  );
}

/** Page title row: title, one-line description, actions on the right. */
export function PageHeader({ title, subtitle, actions, eyebrow }: { title: string; subtitle?: ReactNode; actions?: ReactNode; eyebrow?: string }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0 max-w-2xl">
        {eyebrow && <p className="label mb-1">{eyebrow}</p>}
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** A key figure: label, value, optional hint. */
export function Stat({ label, value, hint, className }: { label: ReactNode; value: ReactNode; hint?: ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0", className)}>
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="tabular mt-1 text-2xl font-semibold tracking-tight text-foreground">{value}</p>
      {hint && <p className="mt-0.5 truncate text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** The Steward mark: a solid tile with three agenda bars (the day, in order). */
export function Monogram({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn("size-7 shrink-0", className)} aria-hidden>
      <rect width="32" height="32" rx="8" className="fill-foreground" />
      <rect x="8" y="9" width="16" height="3" rx="1.5" className="fill-background" />
      <rect x="8" y="14.5" width="11" height="3" rx="1.5" className="fill-background" opacity="0.75" />
      <rect x="8" y="20" width="7" height="3" rx="1.5" fill="var(--brand)" />
    </svg>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div role="alert" className="flex items-start gap-2 rounded-md border border-danger/25 bg-danger/5 px-3 py-2 text-sm text-danger">
      <AlertCircle className="mt-0.5 size-4 shrink-0" />
      <span>{error instanceof Error ? error.message : String(error)}</span>
    </div>
  );
}
