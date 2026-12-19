/**
 * Choosing the active models on one connection, then the check: Steward saves the choice, sends a
 * tiny request (up to 20 s) and shows the provider's reason on failure. When a smaller model on the
 * same connection did answer, it offers to switch to it. "Continue anyway" never blocks.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, CheckCircle2, ChevronRight, Loader2 } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { CatalogModel, CheckResult, ModelConnection, ProviderEntry, SelectResult } from "@/lib/api.ts";
import { modelsApi } from "@/lib/api.ts";
import { defaultModels, findModel } from "@/lib/models.ts";
import { Button, cn } from "../ui.tsx";
import { ModelPickerDialog } from "./ModelPicker.tsx";
import { Capabilities, PriceText, ProviderMark, modelFacts } from "./shared.tsx";

export type CheckPhase = "checking" | "ok" | "error";

/** Seconds since `running` became true (for the "up to 20 s" check). */
function useElapsed(running: boolean): number {
  const [s, setS] = useState(0);
  useEffect(() => {
    if (!running) return;
    setS(0);
    const started = Date.now();
    const t = setInterval(() => setS(Math.floor((Date.now() - started) / 1000)), 500);
    return () => clearInterval(t);
  }, [running]);
  return s;
}

/** The check's status line: spinner, success, or the provider's reason with a fallback offer. */
export function CheckStatus({
  phase,
  modelName,
  result,
  onSwitch,
  switching,
  onContinue,
  continueLabel = "Continue anyway",
}: {
  phase: CheckPhase;
  modelName: string;
  result?: CheckResult;
  onSwitch?: (fallback: NonNullable<CheckResult["fallback"]>) => void;
  switching?: boolean;
  onContinue?: () => void;
  continueLabel?: string;
}) {
  const elapsed = useElapsed(phase === "checking");
  if (phase === "checking")
    return (
      <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-muted/30 px-4 py-3 text-[13px]">
        <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
        <span className="min-w-0 flex-1">
          {elapsed < 20 ? (
            <>
              Checking {modelName} with a tiny request… <span className="tabular text-muted-foreground">{elapsed} s</span>
            </>
          ) : (
            <>Still checking. It finishes in the background if you go on.</>
          )}
        </span>
        {onContinue && (
          <Button size="sm" variant="ghost" className="h-7" onClick={onContinue}>
            {continueLabel}
          </Button>
        )}
      </div>
    );
  if (phase === "ok")
    return (
      <div role="status" className="flex items-center gap-2 rounded-lg border border-success/25 bg-success/5 px-4 py-3 text-[13px]">
        <CheckCircle2 className="size-4 shrink-0 text-success" />
        <span className="min-w-0 flex-1 text-foreground">{modelName} answered. You're connected.</span>
      </div>
    );
  return (
    <div role="alert" className="space-y-3 rounded-lg border border-danger/25 bg-danger/5 px-4 py-3 text-[13px]">
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" />
        <div className="min-w-0">
          <p className="font-medium text-danger">{modelName} didn't answer</p>
          <p className="mt-0.5 break-words text-muted-foreground">{result?.error ?? "The provider gave no reason."}</p>
          {result?.fallback ? (
            <p className="mt-1 text-muted-foreground">{result.fallback.name}, a smaller model on the same connection, did answer.</p>
          ) : (
            <p className="mt-1 text-muted-foreground">Check the key and the account's credit, or choose another model or provider.</p>
          )}
        </div>
      </div>
      {(result?.fallback || onContinue) && (
        <div className="flex flex-wrap items-center gap-2 pl-6">
          {result?.fallback && onSwitch && (
            <Button size="sm" variant="primary" loading={switching} onClick={() => onSwitch(result.fallback!)}>
              Switch to {result.fallback.name}
            </Button>
          )}
          {onContinue && (
            <Button size="sm" variant="ghost" onClick={onContinue}>
              {continueLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** A model as a clickable summary row: name, id, price and facts, with a chevron. */
export function ModelRow({ label, model, id, onClick, disabled }: { label: ReactNode; model: CatalogModel | undefined; id: string; onClick?: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || !onClick}
      className="group flex w-full items-center gap-3 rounded-md border bg-background px-3.5 py-2.5 text-left transition-colors enabled:hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-70"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-xs text-muted-foreground">{label}</span>
        <span className="mt-0.5 flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{model?.name ?? id}</span>
          {model && <Capabilities model={model} className="hidden sm:inline-flex" />}
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          <span className="font-mono text-[11px]">{id}</span>
          {model && modelFacts(model) ? ` · ${modelFacts(model)}` : ""}
        </span>
      </span>
      {model && <PriceText model={model} className="shrink-0 text-xs" />}
      {onClick && !disabled && <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />}
    </button>
  );
}

/**
 * Pick the chat model and the quick-task model on one connection, then run the check.
 * `onDone` fires on "Done" / "Continue anyway"; the selection is saved either way.
 */
export function SelectionPane({
  connection,
  provider,
  connections,
  providers,
  initialModel,
  initialFast,
  onDone,
  onBack,
  onPickMain,
  doneLabel = "Done",
  className,
}: {
  connection: ModelConnection;
  provider: ProviderEntry | undefined;
  connections: ModelConnection[];
  providers: ProviderEntry[] | undefined;
  initialModel?: string;
  initialFast?: string;
  onDone?: () => void;
  onBack?: () => void;
  /** Replaces the built-in main-model picker (e.g. go back to the full picker in a dialog). */
  onPickMain?: () => void;
  doneLabel?: string;
  className?: string;
}) {
  const qc = useQueryClient();
  const defaults = defaultModels(connection, provider);
  const [model, setModel] = useState(initialModel ?? defaults?.main ?? "");
  const [fast, setFast] = useState(initialFast ?? defaults?.fast ?? model);
  const [picking, setPicking] = useState<"main" | "fast" | null>(null);
  const select = useMutation({
    mutationFn: (body: { model: string; fastModel: string }) => modelsApi.select({ connectionId: connection.id, ...body }),
    onSettled: () => qc.invalidateQueries({ predicate: (q) => ["models", "setup", "connectors", "chat-model"].includes(String(q.queryKey[0])) }),
  });
  const result: SelectResult | undefined = select.data;
  const phase: CheckPhase | null = select.isPending ? "checking" : result ? (result.ok ? "ok" : "error") : select.error ? "error" : null;
  const chosen = findModel(connection, model);

  if (!connection.models.length)
    return <p className="text-[13px] text-muted-foreground">This connection has no models yet. Use Reload models under Manage once the server is running.</p>;

  return (
    <div className={cn("space-y-4", className)}>
      <div className="flex items-center gap-2.5">
        {onBack && (
          <Button size="icon" variant="ghost" onClick={onBack} aria-label="Back">
            <ArrowLeft className="size-4" />
          </Button>
        )}
        <ProviderMark provider={connection.provider} label={provider?.label} />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{connection.label}</p>
          <p className="text-xs text-muted-foreground">
            {connection.models.length} models {connection.modelsSource === "account" ? "from your account" : "in the catalog"}
          </p>
        </div>
      </div>
      <div className="space-y-2">
        <ModelRow label="Chat, plans and reviews" model={chosen} id={model} onClick={select.isPending ? undefined : (onPickMain ?? (() => setPicking("main")))} />
        <ModelRow label="Quick background work (classifying, short notes)" model={findModel(connection, fast)} id={fast} onClick={select.isPending ? undefined : () => setPicking("fast")} />
      </div>

      {phase ? (
        <CheckStatus
          phase={phase}
          modelName={chosen?.name ?? model}
          result={result ?? (select.error ? { ok: false, error: select.error instanceof Error ? select.error.message : String(select.error) } : undefined)}
          switching={select.isPending}
          onSwitch={(fb) => {
            setModel(fb.model);
            setFast(fb.model);
            select.mutate({ model: fb.model, fastModel: fb.model });
          }}
          onContinue={onDone}
        />
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {phase === "ok" ? (
          onDone && (
            <Button variant="primary" size="sm" onClick={onDone}>
              {doneLabel}
            </Button>
          )
        ) : phase === "checking" ? null : (
          <Button variant={phase === "error" && result?.fallback ? "secondary" : "primary"} size="sm" disabled={!model} onClick={() => select.mutate({ model, fastModel: fast || model })}>
            {phase === "error" ? "Try again" : `Use ${chosen?.name ?? model}`}
          </Button>
        )}
      </div>

      <ModelPickerDialog
        open={picking !== null}
        onOpenChange={(o) => !o && setPicking(null)}
        title={picking === "fast" ? "Quick background work" : "Choose a model"}
        description={picking === "fast" ? `A cheaper, faster model from ${connection.label}. Cheapest first.` : undefined}
        connections={connections}
        providers={providers}
        connectionId={connection.id}
        mode={picking === "fast" ? "cheap" : "recommended"}
        current={{ connectionId: connection.id, model: picking === "fast" ? fast : model }}
        onChoose={(_c, m) => {
          if (picking === "fast") setFast(m.id);
          else setModel(m.id);
          select.reset();
          setPicking(null);
        }}
      />
    </div>
  );
}
