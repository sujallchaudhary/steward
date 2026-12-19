/** The two dialogs of the Models screens: Change model (picker → confirm + check) and Add connection. */
import { CheckCircle2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ModelConnection, ModelsView, ProviderEntry } from "@/lib/api.ts";
import { Button } from "../ui.tsx";
import { AddConnection } from "./AddConnection.tsx";
import { ModelList } from "./ModelPicker.tsx";
import { SelectionPane } from "./SelectModel.tsx";
import { providerOf } from "./shared.tsx";

/** Change model: choose from every connection, then confirm the quick-work model and run the check. */
export function ChangeModelDialog({
  open,
  onOpenChange,
  view,
  providers,
  connectionId,
  onAddConnection,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  view: ModelsView;
  providers: ProviderEntry[] | undefined;
  /** Start limited to one connection (from Manage). */
  connectionId?: string;
  onAddConnection?: () => void;
}) {
  const [chosen, setChosen] = useState<{ connection: ModelConnection; model: string } | null>(null);
  useEffect(() => {
    if (open) setChosen(null);
  }, [open]);
  const sel = view.selection;
  const close = () => onOpenChange(false);
  // Keep the current quick-work model when staying on the same connection.
  const initialFast = chosen && sel?.connectionId === chosen.connection.id ? sel.fastModel : undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="border-b px-4 pt-4 pb-3 text-left">
          <DialogTitle className="text-base">{chosen ? "Use this model" : "Choose a model"}</DialogTitle>
          <DialogDescription className="text-[13px]">
            {chosen
              ? "Steward also needs a cheaper model on the same connection for quick background work. Choosing runs a tiny check."
              : "Grouped by connection, recommended first. Prices are per million input / output tokens."}
          </DialogDescription>
        </DialogHeader>
        {open && !chosen && (
          <ModelList
            connections={view.connections}
            providers={providers}
            selection={sel}
            current={sel ? { connectionId: sel.connectionId, model: sel.model } : null}
            connectionId={connectionId}
            onChoose={(connection, m) => setChosen({ connection, model: m.id })}
            onAddConnection={onAddConnection}
          />
        )}
        {open && chosen && (
          <SelectionPane
            key={`${chosen.connection.id}/${chosen.model}`}
            className="p-4"
            connection={view.connections.find((c) => c.id === chosen.connection.id) ?? chosen.connection}
            provider={providerOf(providers, chosen.connection)}
            connections={view.connections}
            providers={providers}
            initialModel={chosen.model}
            initialFast={initialFast}
            onBack={() => setChosen(null)}
            onPickMain={() => setChosen(null)}
            onDone={close}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Add connection: provider → fields → connected; then offers its recommended model (kept optional when one already works). */
export function AddConnectionDialog({
  open,
  onOpenChange,
  view,
  providers,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  view: ModelsView | undefined;
  providers: ProviderEntry[] | undefined;
}) {
  const [added, setAdded] = useState<ModelConnection | null>(null);
  useEffect(() => {
    if (open) setAdded(null);
  }, [open]);
  const close = () => onOpenChange(false);
  const hasWorkingChoice = Boolean(view?.selection);
  const connection = added ? (view?.connections.find((c) => c.id === added.id) ?? added) : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-xl" onOpenAutoFocus={(e) => added && e.preventDefault()}>
        <DialogHeader className="border-b px-5 pt-4 pb-3 text-left">
          <DialogTitle className="text-base">{added ? "Connected" : "Add connection"}</DialogTitle>
          <DialogDescription className="text-[13px]">
            {added ? "Choose which of its models Steward uses, or keep your current model." : "Choose a provider, paste a key, and pick a model. Every model's price is already loaded."}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[80vh] overflow-y-auto p-5">
          {open && !connection && providers && <AddConnection providers={providers} onConnected={setAdded} />}
          {open && connection && (
            <div className="space-y-4">
              <p className="flex items-center gap-2 rounded-lg border border-success/25 bg-success/5 px-4 py-2.5 text-[13px]">
                <CheckCircle2 className="size-4 shrink-0 text-success" />
                <span>
                  Connected to {connection.label}. Found <span className="tabular font-medium">{connection.models.length}</span> models
                  {connection.modelsSource === "account" ? " on your account" : " in the catalog"}.
                </span>
              </p>
              {view && (
                <SelectionPane connection={connection} provider={providerOf(providers, connection)} connections={view.connections.some((c) => c.id === connection.id) ? view.connections : [...view.connections, connection]} providers={providers} onDone={close} />
              )}
              {hasWorkingChoice && (
                <div className="flex justify-start border-t pt-3">
                  <Button size="sm" variant="ghost" onClick={close}>
                    Keep my current model
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
