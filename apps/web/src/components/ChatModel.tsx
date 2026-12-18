import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { type ChatModelView, type EvalResult, api } from "../lib/api.ts";
import { EnvLock, SaveHint, SettingsCard } from "./ConfigForm.tsx";
import { Badge, Button, ErrorNote, Input, cn } from "./ui.tsx";

const CUSTOM = "__custom__";

const pct = (r: EvalResult) => Math.round((r.passed / r.total) * 100);
const money = (n: number) => (n >= 1 ? `$${n}` : `$${n.toFixed(2)}`);

/** Eval pass rate: a short meter plus "47/50", or a pointer to run the evals. */
function EvalScore({ r, className }: { r: EvalResult | null; className?: string }) {
  if (!r) return <span className={cn("text-xs text-muted-foreground", className)}>Not measured</span>;
  const p = pct(r);
  return (
    <span className={cn("inline-flex items-center gap-2 text-xs", className)} title={`${r.passed} of ${r.total} eval cases passed${r.at ? `, ${r.at.slice(0, 10)}` : ""}`}>
      <span className="relative h-1 w-10 overflow-hidden rounded-full bg-muted" aria-hidden>
        <span className={cn("absolute inset-y-0 left-0 rounded-full", p >= 90 ? "bg-success" : p >= 75 ? "bg-warning" : "bg-danger")} style={{ width: `${p}%` }} />
      </span>
      <span className="tabular font-medium text-foreground">{p}%</span>
      <span className="tabular text-muted-foreground">
        {r.passed}/{r.total}
      </span>
    </span>
  );
}

/** One selectable tier: radio, name, quality hint, and price/evals on the right. */
function TierOption({ value, checked, title, tag, hint, aside, children }: { value: string; checked: boolean; title: string; tag?: string; hint?: string; aside?: React.ReactNode; children?: React.ReactNode }) {
  const id = `chat-model-${value}`;
  return (
    <label
      htmlFor={id}
      className={cn(
        "flex cursor-pointer items-start gap-3 rounded-md border bg-card px-3.5 py-3 transition-colors hover:bg-muted/40",
        checked && "border-foreground/30 bg-muted/40 ring-1 ring-foreground/10",
      )}
    >
      <RadioGroupItem id={id} value={value} className="mt-0.5" />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-foreground">{title}</span>
          {tag && <Badge>{tag}</Badge>}
        </span>
        {hint && <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">{hint}</span>}
        {children}
      </span>
      {aside && <span className="hidden shrink-0 flex-col items-end gap-1 pt-px text-right sm:flex">{aside}</span>}
    </label>
  );
}

/** Chat model tier (Claude providers) and the experimental deferred-tools toggle, on the Claude connector. */
export function ChatModel() {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: ["chat-model"], queryFn: () => api.get<ChatModelView>("/api/config/chat-model") });
  const [choice, setChoice] = useState("");
  const [custom, setCustom] = useState("");
  const [defer, setDefer] = useState(false);
  useEffect(() => {
    if (!data) return;
    const known = data.tiers.some((t) => t.model === data.model);
    setChoice(known ? data.model : CUSTOM);
    setCustom(known ? "" : data.model);
    setDefer(data.deferTools);
  }, [data]);

  const save = useMutation({
    mutationFn: (values: Record<string, string>) => api.put("/api/config/chat", { values }),
    onSuccess: () => qc.invalidateQueries(),
  });

  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  const model = choice === CUSTOM ? custom.trim() : choice;
  const patch: Record<string, string> = {};
  if (!data.modelLocked && model && model !== data.model) patch.model = model;
  if (!data.deferLocked && defer !== data.deferTools) patch.deferTools = defer ? "on" : "off";
  const pending = Object.keys(patch).length > 0;
  const modelDisabled = !data.applies || data.modelLocked;
  const deferEnabled = data.deferAvailable && !data.deferLocked;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (pending) save.mutate(patch);
      }}
    >
      <SettingsCard
        title={
          <span className="flex items-center gap-2">
            Chat model {data.modelLocked && <EnvLock name={data.env.model} />}
          </span>
        }
        description={
          data.applies
            ? "The model that answers your messages. Prices are per million input / output tokens; evals are Steward's own test suite."
            : "Applies to Claude providers only. With your current provider, chat uses the Main model under AI model settings."
        }
        bodyClassName="p-0"
        footer={
          <>
            <SaveHint saved={save.isSuccess && !pending} savedText="Saved. Applies from the next message.">
              Switching starts a fresh prompt cache. Compare cost on Usage.
            </SaveHint>
            <Button type="submit" variant="primary" size="sm" loading={save.isPending} disabled={!pending}>
              Save
            </Button>
          </>
        }
      >
        <fieldset disabled={modelDisabled} className={cn("px-5 pt-4 pb-5", modelDisabled && "opacity-60")}>
          <legend className="sr-only">Chat model</legend>
          <RadioGroup value={choice} onValueChange={setChoice} disabled={modelDisabled} className="gap-2">
            {data.tiers.map((t) => {
              const [tag, name] = t.label.includes(" · ") ? t.label.split(" · ") : [undefined, t.label];
              const hint = t.price ? t.hint.replace(/\s*\$.*$/, "") : t.hint;
              return (
                <TierOption
                  key={t.model}
                  value={t.model}
                  checked={choice === t.model}
                  title={name ?? t.label}
                  tag={tag}
                  hint={hint}
                  aside={
                    <>
                      <span className="tabular text-xs text-foreground">{t.price ? `${money(t.price.input)} / ${money(t.price.output)}` : "Price unknown"}</span>
                      <EvalScore r={t.eval} />
                    </>
                  }
                >
                  <span className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 sm:hidden">
                    {t.price && <span className="tabular text-xs text-muted-foreground">{`${money(t.price.input)} / ${money(t.price.output)}`}</span>}
                    <EvalScore r={t.eval} />
                  </span>
                </TierOption>
              );
            })}
            <TierOption value={CUSTOM} checked={choice === CUSTOM} title="Custom model" hint="Any Claude model id your provider accepts." aside={choice === CUSTOM ? <EvalScore r={data.customEval} /> : undefined}>
              {choice === CUSTOM && (
                <Input
                  className="mt-2.5 font-mono text-[13px]"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="a Claude model id"
                  aria-label="Custom model id"
                  value={custom}
                  onChange={(e) => setCustom(e.target.value)}
                />
              )}
            </TierOption>
          </RadioGroup>
          {!data.tiers.some((t) => t.eval) && (
            <p className="mt-3 text-xs text-muted-foreground">
              No eval results yet. Run <code className="rounded border bg-muted px-1 py-px font-mono text-[11px]">npm run eval</code> to measure each tier.
            </p>
          )}
        </fieldset>

        <div className={cn("flex items-start justify-between gap-6 border-t px-5 py-4", !deferEnabled && "opacity-60")}>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor="chat-defer-tools" className="text-[13px]">
                Load rarely used tools on demand
              </Label>
              <Badge tone="info">Experimental</Badge>
              {data.deferLocked && <EnvLock name={data.env.deferTools} />}
            </div>
            <p className="mt-1.5 max-w-xl text-xs leading-relaxed text-muted-foreground">
              {data.deferAvailable ? (
                <>
                  About 25 everyday tools stay loaded; Claude searches for the rest when needed. Keep it only if{" "}
                  <code className="rounded border bg-muted px-1 py-px font-mono text-[11px]">npm run eval -- --defer-tools</code> holds the pass rate and cost per message drops.
                </>
              ) : (
                "Claude API only."
              )}
            </p>
            {data.deferAvailable && (
              <p className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
                With deferred tools <EvalScore r={data.tiers.find((t) => t.model === data.model)?.evalDeferred ?? null} />
              </p>
            )}
          </div>
          <Switch id="chat-defer-tools" checked={defer} disabled={!deferEnabled} onCheckedChange={setDefer} className="mt-0.5" />
        </div>
        {save.error && (
          <div className="px-5 pb-4">
            <ErrorNote error={save.error} />
          </div>
        )}
      </SettingsCard>
    </form>
  );
}
