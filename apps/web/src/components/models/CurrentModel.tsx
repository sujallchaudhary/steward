/** "When you talk to Steward, it uses …": the active model, its quick-work model, price and the last check. */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronsUpDown, RefreshCw } from "lucide-react";
import { useState } from "react";
import { type ModelsView, type ProviderEntry, modelsApi } from "@/lib/api.ts";
import { findModel, formatContext, modelName, needsAttention, priceSentence } from "@/lib/models.ts";
import { relative } from "@/lib/format.ts";
import { SettingsCard } from "../ConfigForm.tsx";
import { EvalScore } from "../ChatModel.tsx";
import { Button, Empty, StatusDot } from "../ui.tsx";
import { ModelPickerDialog } from "./ModelPicker.tsx";
import { CheckStatus } from "./SelectModel.tsx";
import { Capabilities, PriceText, ProviderMark, evalFor, providerOf, useEvals } from "./shared.tsx";

export function CurrentModel({ view, providers, onChange, onAdd }: { view: ModelsView; providers: ProviderEntry[] | undefined; onChange: () => void; onAdd: () => void }) {
  const qc = useQueryClient();
  const evals = useEvals();
  const [pickFast, setPickFast] = useState(false);
  const sel = view.selection;
  const conn = sel ? view.connections.find((c) => c.id === sel.connectionId) : undefined;
  const provider = providerOf(providers, conn);
  const main = findModel(conn, sel?.model);
  const fast = findModel(conn, sel?.fastModel);
  const refresh = () => qc.invalidateQueries({ predicate: (q) => ["models", "setup"].includes(String(q.queryKey[0])) });
  const check = useMutation({ mutationFn: modelsApi.check, onSettled: refresh });
  const setFast = useMutation({ mutationFn: (fastModel: string) => modelsApi.select({ connectionId: sel!.connectionId, model: sel!.model, fastModel }), onSettled: refresh });
  const switchTo = useMutation({ mutationFn: (model: string) => modelsApi.select({ connectionId: sel!.connectionId, model, fastModel: model }), onSettled: refresh });

  if (!sel || !conn)
    return (
      <SettingsCard title="Chat model" description="The model Steward thinks and replies with.">
        <Empty
          action={
            <div className="mt-1 flex flex-wrap justify-center gap-2">
              {view.connections.length > 0 && (
                <Button size="sm" variant="primary" onClick={onChange}>
                  Choose a model
                </Button>
              )}
              <Button size="sm" variant={view.connections.length ? "secondary" : "primary"} onClick={onAdd}>
                Add connection
              </Button>
            </div>
          }
        >
          {view.connections.length ? "No model chosen yet. Pick one from your connections." : "Connect a model service to start. Every provider's models and prices are already loaded."}
        </Empty>
      </SettingsCard>
    );

  const ev = evalFor(evals, sel.model);
  const latest = switchTo.data ?? setFast.data ?? check.data;
  const busy = check.isPending || setFast.isPending || switchTo.isPending;
  const ctx = main ? formatContext(main.contextWindow) : null;

  return (
    <SettingsCard
      title="Chat model"
      description="Used for chat, plans and reviews. Quick background work uses a cheaper model on the same connection."
      footer={
        <>
          <span className="min-w-0 flex-1">
            {conn.checkedAt ? `Last checked ${relative(conn.checkedAt)}.` : "Not checked yet."} Switching starts a fresh prompt cache; compare cost on Usage.
          </span>
          <Button size="sm" onClick={() => check.mutate()} loading={check.isPending} title="Sends one tiny request (a fraction of a cent)">
            {!check.isPending && <RefreshCw className="size-3.5" />} Check again
          </Button>
        </>
      }
    >
      <p className="text-[13px] text-muted-foreground">When you talk to Steward, it uses</p>
      <button
        type="button"
        onClick={onChange}
        className="group mt-2 flex w-full items-center gap-3 rounded-lg border bg-background px-4 py-3 text-left shadow-xs transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        aria-label={`Change model (now ${main?.name ?? sel.model})`}
      >
        <ProviderMark provider={conn.provider} label={provider?.label} size="lg" />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-base font-semibold tracking-tight text-foreground">{main?.name ?? sel.model}</span>
            {main && <Capabilities model={main} />}
          </span>
          <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span className="truncate">via {conn.label}</span>
            <span aria-hidden>·</span>
            <span className="font-mono text-[11px]">{sel.model}</span>
          </span>
        </span>
        <span className="hidden shrink-0 items-center gap-1.5 text-[13px] font-medium text-foreground sm:inline-flex">
          Change model <ChevronsUpDown className="size-4 text-muted-foreground" />
        </span>
        <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground sm:hidden" />
      </button>

      <dl className="mt-4 grid gap-x-6 gap-y-3 text-[13px] sm:grid-cols-3">
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Price</dt>
          <dd className="tabular mt-0.5 text-foreground">{main ? priceSentence(main.price, main.free, main.plan) : "Price unknown"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Context</dt>
          <dd className="tabular mt-0.5 text-foreground">{ctx ? `${ctx} tokens` : "Unknown"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Steward evals</dt>
          <dd className="mt-0.5">{ev ? <EvalScore r={ev} /> : <span className="text-xs text-muted-foreground">Not measured</span>}</dd>
        </div>
      </dl>

      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border bg-muted/30 px-3.5 py-2.5 text-[13px]">
        <span className="text-muted-foreground">Quick background work</span>
        <span className="min-w-0 truncate font-medium text-foreground">{fast?.name ?? modelName(conn, sel.fastModel)}</span>
        {fast && <PriceText model={fast} className="text-xs" />}
        <Button size="sm" variant="ghost" className="ml-auto h-7 px-2 text-xs" onClick={() => setPickFast(true)} disabled={busy}>
          Change
        </Button>
      </div>

      {(busy || latest || needsAttention(conn)) && (
        <div className="mt-4">
          <CheckStatus
            phase={busy ? "checking" : latest ? (latest.ok ? "ok" : "error") : "error"}
            modelName={main?.name ?? sel.model}
            result={latest ?? { ok: false, error: conn.error }}
            switching={switchTo.isPending}
            onSwitch={(fb) => switchTo.mutate(fb.model)}
          />
        </div>
      )}

      <ModelPickerDialog
        open={pickFast}
        onOpenChange={setPickFast}
        title="Quick background work"
        description={`A cheaper, faster model from ${conn.label} for classifying, short notes and checks. Cheapest first.`}
        connections={view.connections}
        providers={providers}
        connectionId={conn.id}
        mode="cheap"
        current={{ connectionId: conn.id, model: sel.fastModel }}
        onChoose={(_c, m) => {
          setPickFast(false);
          if (m.id !== sel.fastModel) setFast.mutate(m.id);
        }}
      />
    </SettingsCard>
  );
}

/** One row per connection: status (with the provider's reason), model count, Manage. */
export function ConnectionsList({ view, providers, onManage, onAdd }: { view: ModelsView; providers: ProviderEntry[] | undefined; onManage: (id: string) => void; onAdd: () => void }) {
  return (
    <SettingsCard
      title="Connections"
      description="Model services Steward can use. Add more than one and switch any time."
      bodyClassName="p-0"
      action={
        <Button size="sm" onClick={onAdd}>
          Add connection
        </Button>
      }
    >
      {view.connections.length === 0 ? (
        <p className="border-t px-5 py-6 text-center text-[13px] text-muted-foreground">No connections yet.</p>
      ) : (
        <ul className="divide-y border-t">
          {view.connections.map((c) => {
            const p = providerOf(providers, c);
            const attention = needsAttention(c);
            const inUse = view.selection?.connectionId === c.id;
            return (
              <li key={c.id} className="flex cursor-pointer items-center gap-3.5 px-5 py-3 transition-colors hover:bg-muted/40" onClick={(e) => !(e.target as HTMLElement).closest("button") && onManage(c.id)}>
                <ProviderMark provider={c.provider} label={p?.label} />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium">{c.label}</span>
                    {inUse && <span className="shrink-0 rounded-md bg-brand-soft px-1.5 text-[11px] font-medium text-brand">In use</span>}
                    {c.lockedByEnv && <span className="hidden shrink-0 text-[11px] text-muted-foreground sm:inline">Set on the server</span>}
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground" title={attention ? c.error : undefined}>
                    {attention ? (
                      <span className="text-danger">Needs attention{c.error ? `: ${c.error}` : ""}</span>
                    ) : (
                      <>
                        {c.label !== p?.label && p ? `${p.label} · ` : ""}
                        {c.models.length} models{c.modelsSource === "account" ? " from your account" : ""}
                      </>
                    )}
                  </p>
                </div>
                <div className="hidden w-32 shrink-0 md:block">
                  <StatusDot tone={c.status === "ok" ? "good" : attention ? "bad" : "neutral"}>{c.status === "ok" ? "Connected" : attention ? "Needs attention" : c.status === "checking" ? "Checking…" : "Not checked yet"}</StatusDot>
                </div>
                <Button size="sm" variant={attention ? "primary" : "secondary"} className="w-24 shrink-0" onClick={() => onManage(c.id)} aria-label={`Manage ${c.label}`}>
                  {attention ? "Fix" : "Manage"}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </SettingsCard>
  );
}
