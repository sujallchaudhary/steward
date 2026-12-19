import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Lock } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type ConfigField, type ConfigResponse, type ConfigSection, api } from "../lib/api.ts";
import { Button, ErrorNote, Input, cn } from "./ui.tsx";

export function useConfig() {
  return useQuery({ queryKey: ["config"], queryFn: () => api.get<ConfigResponse>("/api/config") });
}

/**
 * A settings section card (Vercel-style): title and description on top, content, and an optional
 * footer row for the hint and the Save button. Shared by Settings, Connectors and the forms here.
 */
export function SettingsCard({
  id,
  title,
  description,
  action,
  footer,
  children,
  className,
  bodyClassName,
}: {
  id?: string;
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section id={id} className={cn("scroll-mt-20 overflow-hidden rounded-lg border bg-card text-card-foreground shadow-xs", className)}>
      {(title || description) && (
        <div className="flex items-start justify-between gap-4 px-5 pt-5">
          <div className="min-w-0">
            {title && <h2 className="text-[15px] font-semibold tracking-tight text-foreground">{title}</h2>}
            {description && <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">{description}</p>}
          </div>
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </div>
      )}
      <div className={cn("p-5", bodyClassName)}>{children}</div>
      {footer && <div className="flex min-h-14 flex-wrap items-center justify-between gap-3 border-t bg-muted/30 px-5 py-3 text-[13px] text-muted-foreground">{footer}</div>}
    </section>
  );
}

/** A labelled form row: label (with optional adornment), the control, and help text underneath. */
export function SettingField({
  label,
  htmlFor,
  hint,
  adornment,
  children,
  className,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  adornment?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      <div className="flex min-h-4 items-center gap-2">
        <Label htmlFor={htmlFor} className="text-[13px]">
          {label}
        </Label>
        {adornment}
      </div>
      {children}
      {hint && <p className="text-xs leading-relaxed text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** "Set on the server" marker for env-managed values. */
export function EnvLock({ name }: { name: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="inline-flex cursor-default items-center gap-1 rounded-md border bg-muted/60 px-1.5 py-px font-mono text-[10.5px] font-normal text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          <Lock className="size-2.5" />
          {name}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-64">Set by {name} in the server environment. Remove it there to manage this value here.</TooltipContent>
    </Tooltip>
  );
}

/** Footer status: a quiet hint, or a confirmation once saved. */
export function SaveHint({ saved, savedText, children }: { saved: boolean; savedText: string; children?: ReactNode }) {
  return saved ? (
    <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-success">
      <Check className="size-3.5" />
      {savedText}
    </span>
  ) : (
    <span className="min-w-0 flex-1">{children}</span>
  );
}

const initial = (fields: ConfigField[]) =>
  Object.fromEntries(fields.map((f) => [f.key, f.type === "secret" || f.value === null ? "" : String(f.value)])) as Record<string, string>;

/** Radix Select can't hold an empty value; these stand in for "" and "Other…". */
const DEFAULT = "__default__";
const OTHER = "__other__";

/**
 * A settings form for one dashboard-managed section. Secrets are write-only: the server never
 * sends them back, so an empty secret field means "keep what's saved".
 */
export function ConfigForm({
  section,
  submitLabel = "Save",
  onSaved,
  title,
  description,
  hint = "Encrypted on your server. Applies without a restart.",
  className,
  omit,
  children,
}: {
  section: ConfigSection;
  /** Extra content under the fields (e.g. what's detected now). */
  children?: ReactNode;
  /** Fields edited elsewhere (e.g. provider and model by a catalog picker): not shown or sent here. */
  omit?: string[];
  submitLabel?: string;
  onSaved?: () => void;
  title?: ReactNode;
  description?: ReactNode;
  hint?: ReactNode;
  className?: string;
}) {
  const qc = useQueryClient();
  const { data, error, isLoading } = useConfig();
  const fields = useMemo(() => data?.sections[section] ?? [], [data, section]);
  const [values, setValues] = useState<Record<string, string>>({});
  /** Fields with suggestions where the user picked "Other…" (a free-text value). */
  const [custom, setCustom] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setValues(initial(fields));
    setCustom({});
  }, [fields]);

  const save = useMutation({
    mutationFn: (patch: Record<string, string | number | null>) => api.put<ConfigResponse>(`/api/config/${section}`, { values: patch }),
    onSuccess: async () => {
      await qc.invalidateQueries();
      onSaved?.();
    },
  });

  if (isLoading) return null;
  if (error) return <ErrorNote error={error} />;
  if (!fields.length) return null;

  const visible = (f: ConfigField) => !omit?.includes(f.key) && (!f.showIf || f.showIf.in.includes(values[f.showIf.key] ?? ""));
  const changes = () => {
    const patch: Record<string, string | number | null> = {};
    for (const f of fields) {
      if (f.source === "env" || !visible(f)) continue;
      const v = (values[f.key] ?? "").trim();
      if (f.type === "secret") {
        if (v) patch[f.key] = v;
      } else if (v !== (f.value === null ? "" : String(f.value))) {
        patch[f.key] = v === "" ? null : f.type === "number" ? Number(v) : v;
      }
    }
    return patch;
  };
  if (!fields.some(visible)) return null;
  const pending = Object.keys(changes()).length > 0;
  const set = (key: string, v: string) => setValues({ ...values, [key]: v });

  const control = (f: ConfigField, id: string, locked: boolean) => {
    const suggested = f.choices?.byValue[values[f.choices.key] ?? ""];
    if (suggested?.length && !locked) {
      const v = values[f.key] ?? "";
      const isOther = custom[f.key] || (v !== "" && !suggested.some((o) => o.value === v));
      return (
        <>
          <Select
            value={isOther ? OTHER : v === "" ? DEFAULT : v}
            onValueChange={(next) => {
              setCustom({ ...custom, [f.key]: next === OTHER });
              set(f.key, next === OTHER || next === DEFAULT ? "" : next);
            }}
          >
            <SelectTrigger id={id} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT}>Provider default</SelectItem>
              {suggested.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
              <SelectSeparator />
              <SelectItem value={OTHER}>Other model…</SelectItem>
            </SelectContent>
          </Select>
          {isOther && <Input className="font-mono text-[13px]" autoComplete="off" spellCheck={false} placeholder="model id" aria-label={`${f.label}: model id`} value={v} onChange={(e) => set(f.key, e.target.value)} />}
        </>
      );
    }
    if (f.type === "select") {
      return (
        <Select disabled={locked} value={values[f.key] || undefined} onValueChange={(v) => set(f.key, v)}>
          <SelectTrigger id={id} className="w-full">
            <SelectValue placeholder="Choose…" />
          </SelectTrigger>
          <SelectContent>
            {f.options?.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    }
    if (f.type === "secret" && !locked) {
      return (
        <div className="flex items-center gap-2">
          <InputGroup>
            <InputGroupInput
              id={id}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={f.isSet ? "••••••••••••  Leave blank to keep" : (f.placeholder ?? "")}
              value={values[f.key] ?? ""}
              onChange={(e) => set(f.key, e.target.value)}
              className="font-mono text-[13px] placeholder:font-sans"
            />
            {f.isSet && (
              <InputGroupAddon align="inline-end" className="text-xs font-normal">
                <Check className="size-3.5 text-success" />
                Saved
              </InputGroupAddon>
            )}
          </InputGroup>
          {f.isSet && (
            <Button type="button" variant="danger" onClick={() => save.mutate({ [f.key]: null })} title="Remove the saved value">
              Remove
            </Button>
          )}
        </div>
      );
    }
    return (
      <Input
        id={id}
        type={f.type === "secret" ? "password" : f.type === "number" ? "number" : "text"}
        step={f.type === "number" ? "0.05" : undefined}
        autoComplete="off"
        spellCheck={false}
        disabled={locked}
        placeholder={locked ? "Managed on the server" : (f.placeholder ?? "")}
        value={values[f.key] ?? ""}
        onChange={(e) => set(f.key, e.target.value)}
        className={cn(locked && "bg-muted/50", f.type === "number" && "tabular max-w-48")}
      />
    );
  };

  return (
    <form
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(changes());
      }}
    >
      <SettingsCard
        title={title}
        description={description}
        footer={
          <>
            <SaveHint saved={save.isSuccess && !pending} savedText="Saved. Applied without a restart.">
              {hint}
            </SaveHint>
            <Button type="submit" variant="primary" size="sm" loading={save.isPending} disabled={!pending}>
              {submitLabel}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-5">
          {fields.filter(visible).map((f) => {
            const locked = f.source === "env";
            const id = `cfg-${section}-${f.key}`;
            return (
              <SettingField key={f.key} label={f.label} htmlFor={id} hint={f.help} adornment={locked ? <EnvLock name={f.env} /> : undefined}>
                {control(f, id, locked)}
              </SettingField>
            );
          })}
          {children}
          <ErrorNote error={save.error} />
        </div>
      </SettingsCard>
    </form>
  );
}
