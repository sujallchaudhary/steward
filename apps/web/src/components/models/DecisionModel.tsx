/**
 * Quick decisions: which model judges whether a nudge is worth sending now. Auto (Nace when its
 * key is set, else the fast model), Nace Drex, or any model from any connection (cheapest first).
 * Saving runs one tiny decision check; on failure nothing is saved and the reason is shown.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { type DecisionChoice, type ModelsView, type ProviderEntry, modelsApi } from "@/lib/api.ts";
import { findModel, modelName } from "@/lib/models.ts";
import { Link } from "@/lib/router.tsx";
import { SaveHint, SettingsCard } from "../ConfigForm.tsx";
import { Button, ErrorNote, cn } from "../ui.tsx";
import { ModelPickerDialog } from "./ModelPicker.tsx";
import { PriceText, ProviderMark, providerOf } from "./shared.tsx";

type Draft = { source: DecisionChoice["source"]; connectionId?: string; model?: string };

function Option({ value, title, hint, disabled, children }: { value: string; title: string; hint: React.ReactNode; disabled?: boolean; children?: React.ReactNode }) {
  const id = `decision-${value}`;
  return (
    <div className={cn("flex items-start gap-3 rounded-md border bg-card px-3.5 py-3 has-[button[data-state=checked]]:border-foreground/30 has-[button[data-state=checked]]:bg-muted/40", disabled && "opacity-60")}>
      <RadioGroupItem id={id} value={value} disabled={disabled} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <Label htmlFor={id} className={cn("text-sm font-medium", !disabled && "cursor-pointer")}>
          {title}
        </Label>
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{hint}</p>
        {children}
      </div>
    </div>
  );
}

export function DecisionModel({ view, providers }: { view: ModelsView; providers: ProviderEntry[] | undefined }) {
  const qc = useQueryClient();
  const d = view.decisions;
  const [draft, setDraft] = useState<Draft>({ source: d.source, connectionId: d.connectionId, model: d.model });
  const [picking, setPicking] = useState(false);
  useEffect(() => setDraft({ source: d.source, connectionId: d.connectionId, model: d.model }), [d.source, d.connectionId, d.model]);
  const save = useMutation({
    mutationFn: () => modelsApi.decisions(draft.source === "model" ? draft : { source: draft.source }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["models"] }),
  });
  const conn = draft.connectionId ? view.connections.find((c) => c.id === draft.connectionId) : undefined;
  const chosen = findModel(conn, draft.model);
  const sel = view.selection;
  const selConn = sel ? view.connections.find((c) => c.id === sel.connectionId) : undefined;
  const fastName = sel && selConn ? modelName(selConn, sel.fastModel) : null;
  const pending = draft.source !== d.source || (draft.source === "model" && (draft.connectionId !== d.connectionId || draft.model !== d.model));
  const incomplete = draft.source === "model" && !(draft.connectionId && draft.model);

  return (
    <SettingsCard
      id="decisions"
      title="Quick decisions"
      description="Before Steward sends a nudge, a small model judges whether it's worth sending right now. It sees only counts and times, never your text."
      footer={
        <>
          <SaveHint saved={save.isSuccess && !pending} savedText={`Saved. Now using ${save.data?.active ?? d.active}.`}>
            Now using <span className="font-medium text-foreground">{d.active}</span>
          </SaveHint>
          <Button size="sm" variant="primary" disabled={!pending || incomplete} loading={save.isPending} onClick={() => save.mutate()} title="Runs one tiny decision check first">
            Save
          </Button>
        </>
      }
    >
      <RadioGroup value={draft.source} onValueChange={(v) => setDraft((x) => ({ ...x, source: v as Draft["source"] }))} className="gap-2">
        <Option value="auto" title="Automatic" hint={d.naceConfigured ? "Nace Drex, since its key is set. Falls back to your quick-work model." : fastName ? `Your quick-work model (${fastName}), or Nace once you add its key.` : "Your quick-work model once you connect one, or Nace once you add its key."} />
        <Option
          value="nace"
          title="Nace Drex"
          disabled={!d.naceConfigured}
          hint={
            d.naceConfigured ? (
              "A dedicated decision model with calibrated odds."
            ) : (
              <>
                A dedicated decision model with calibrated odds. Add a key under{" "}
                <Link href="/connectors?open=nace" className="font-medium text-foreground underline underline-offset-4">
                  Connectors
                </Link>{" "}
                first.
              </>
            )
          }
        />
        <Option value="model" title="A model you choose" hint="Any model from any connection, e.g. a Groq Llama, Gemini Flash-Lite, a GPT mini, Haiku or a local model.">
          {draft.source === "model" && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2.5 rounded-md border bg-background px-3 py-2">
              {conn && chosen ? (
                <>
                  <ProviderMark provider={conn.provider} label={providerOf(providers, conn)?.label} size="sm" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium">{chosen.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{conn.label}</span>
                  </span>
                  <PriceText model={chosen} className="text-xs" />
                </>
              ) : (
                <span className="min-w-0 flex-1 text-[13px] text-muted-foreground">{draft.model ? `${draft.model} (not on this connection any more)` : "No model chosen yet."}</span>
              )}
              <Button size="sm" className="h-7 px-2.5 text-xs" onClick={() => setPicking(true)} disabled={view.connections.length === 0}>
                {chosen ? "Change" : "Choose"}
              </Button>
            </div>
          )}
        </Option>
      </RadioGroup>
      {save.error ? (
        <div className="mt-3">
          <ErrorNote error={save.error} />
          <p className="mt-1.5 text-xs text-muted-foreground">Nothing was saved; Steward keeps using {d.active}.</p>
        </div>
      ) : null}

      <ModelPickerDialog
        open={picking}
        onOpenChange={setPicking}
        title="Model for quick decisions"
        description="Cheapest and fastest first. It answers one short question per nudge, so a small model is plenty."
        connections={view.connections}
        providers={providers}
        mode="cheap"
        current={draft.connectionId && draft.model ? { connectionId: draft.connectionId, model: draft.model } : null}
        onChoose={(c, m) => {
          setDraft({ source: "model", connectionId: c.id, model: m.id });
          save.reset();
          setPicking(false);
        }}
      />
    </SettingsCard>
  );
}
