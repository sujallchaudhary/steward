import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { type ConfigField, type ConfigResponse, type ConfigSection, api } from "../lib/api.ts";
import { Button, ErrorNote, Input, Select, cn } from "./ui.tsx";

export function useConfig() {
  return useQuery({ queryKey: ["config"], queryFn: () => api.get<ConfigResponse>("/api/config") });
}

const initial = (fields: ConfigField[]) =>
  Object.fromEntries(fields.map((f) => [f.key, f.type === "secret" || f.value === null ? "" : String(f.value)])) as Record<string, string>;

/**
 * A settings form for one dashboard-managed section. Secrets are write-only: the server never
 * sends them back, so an empty secret field means "keep what's saved".
 */
export function ConfigForm({ section, submitLabel = "Save", onSaved }: { section: ConfigSection; submitLabel?: string; onSaved?: () => void }) {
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

  const visible = (f: ConfigField) => !f.showIf || f.showIf.in.includes(values[f.showIf.key] ?? "");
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
  const pending = Object.keys(changes()).length > 0;

  return (
    <form
      className="mt-4 space-y-3 rounded-xl bg-stone-50 p-4 ring-1 ring-inset ring-[var(--hairline)] dark:bg-stone-900/60"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(changes());
      }}
    >
      {fields.filter(visible).map((f) => {
        const locked = f.source === "env";
        const id = `cfg-${section}-${f.key}`;
        return (
          <div key={f.key}>
            <label htmlFor={id} className="mb-1 flex items-center gap-1.5 text-[12.5px] font-medium text-stone-700 dark:text-stone-300">
              {f.label}
              {locked && (
                <span className="inline-flex items-center gap-1 rounded-full bg-stone-200/70 px-1.5 py-px text-[10.5px] font-normal text-stone-600 dark:bg-stone-800 dark:text-stone-400" title="Remove it from the server environment to manage it here">
                  <Lock className="size-2.5" /> set by {f.env}
                </span>
              )}
              {f.type === "secret" && f.isSet && !locked && <span className="text-[11px] font-normal text-emerald-700 dark:text-emerald-400">saved</span>}
            </label>
            {(() => {
              const suggested = f.choices?.byValue[values[f.choices.key] ?? ""];
              if (!suggested?.length || locked) return null;
              const v = values[f.key] ?? "";
              const isOther = custom[f.key] || (v !== "" && !suggested.some((o) => o.value === v));
              return (
                <>
                  <Select
                    id={id}
                    value={isOther ? "__other__" : v}
                    onChange={(e) => {
                      const next = e.target.value;
                      setCustom({ ...custom, [f.key]: next === "__other__" });
                      setValues({ ...values, [f.key]: next === "__other__" ? "" : next });
                    }}
                  >
                    <option value="">Provider default</option>
                    {suggested.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                    <option value="__other__">Other model…</option>
                  </Select>
                  {isOther && (
                    <Input
                      className="mt-2"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="model id"
                      value={v}
                      onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                    />
                  )}
                </>
              );
            })() ??
            (f.type === "select" ? (
              <Select id={id} disabled={locked} value={values[f.key] ?? ""} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}>
                {f.options?.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            ) : (
              <div className="flex gap-2">
                <Input
                  id={id}
                  type={f.type === "secret" ? "password" : f.type === "number" ? "number" : "text"}
                  step={f.type === "number" ? "0.05" : undefined}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={locked}
                  placeholder={locked ? "(managed on the server)" : f.type === "secret" && f.isSet ? "•••••••• (leave blank to keep)" : (f.placeholder ?? "")}
                  value={values[f.key] ?? ""}
                  onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                  className={cn(locked && "opacity-60")}
                />
                {f.type === "secret" && f.isSet && !locked && (
                  <Button type="button" size="sm" variant="ghost" onClick={() => save.mutate({ [f.key]: null })} title="Remove the saved value">
                    Remove
                  </Button>
                )}
              </div>
            ))}
            {f.help && <p className="mt-1 text-[11.5px] leading-relaxed text-stone-500 dark:text-stone-400">{f.help}</p>}
          </div>
        );
      })}
      <div className="flex items-center gap-3 pt-1">
        <Button type="submit" variant="primary" size="sm" loading={save.isPending} disabled={!pending}>
          {submitLabel}
        </Button>
        {save.isSuccess && !pending && <span className="text-xs text-emerald-700 dark:text-emerald-400">Saved. Applied without a restart.</span>}
      </div>
      <ErrorNote error={save.error} />
    </form>
  );
}
