/**
 * Models: the active chat model (and its quick-work model), the connections it can come from, and
 * the quick-decision model. Every provider's models and prices come pre-loaded from the catalog;
 * you add a connection with a key and choose. Data: /api/models/* (see lib/api.ts modelsApi).
 */
import { useEffect, useState } from "react";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { ChatOptions } from "../components/ChatModel.tsx";
import { CurrentModel, ConnectionsList } from "../components/models/CurrentModel.tsx";
import { ChatGptWelcome } from "../components/models/ChatGpt.tsx";
import { DecisionModel } from "../components/models/DecisionModel.tsx";
import { ManageConnection } from "../components/models/ManageConnection.tsx";
import { AddConnectionDialog, ChangeModelDialog } from "../components/models/ModelDialogs.tsx";
import { providerOf, useCatalog, useModelsView } from "../components/models/shared.tsx";
import { ErrorNote, PageHeader, Spinner } from "../components/ui.tsx";
import { useQueryParam } from "../lib/router.tsx";

export function Models() {
  const view = useModelsView();
  const catalog = useCatalog();
  const providers = catalog.data;
  const [change, setChange] = useState<{ connectionId?: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [manageId, setManageId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  // ?add=1 opens Add connection (links from Get started and Connectors).
  const addParam = useQueryParam("add");
  useEffect(() => {
    if (addParam) setAdding(true);
  }, [addParam]);

  const v = view.data;
  const managed = v?.connections.find((c) => c.id === manageId);

  return (
    <>
      <PageHeader title="Models" subtitle="The AI services Steward thinks with. Every provider's models and prices are pre-loaded: connect with a key (or your ChatGPT plan) and choose." />
      <ChatGptWelcome suspend={adding || change !== null} />
      {view.isLoading || catalog.isLoading ? (
        <Spinner />
      ) : view.error || !v ? (
        <ErrorNote error={view.error ?? "Couldn't load models."} />
      ) : (
        <div className="max-w-3xl space-y-6">
          {catalog.error ? <ErrorNote error={catalog.error} /> : null}
          <CurrentModel view={v} providers={providers} onChange={() => setChange({})} onAdd={() => setAdding(true)} />
          <ConnectionsList
            view={v}
            providers={providers}
            onAdd={() => setAdding(true)}
            onManage={(id) => {
              setManageId(id);
              setSheetOpen(true);
            }}
          />
          <DecisionModel view={v} providers={providers} />
          <ChatOptions />
        </div>
      )}

      {v && (
        <>
          <ChangeModelDialog
            open={change !== null}
            onOpenChange={(o) => !o && setChange(null)}
            view={v}
            providers={providers}
            connectionId={change?.connectionId}
            onAddConnection={() => {
              setChange(null);
              setAdding(true);
            }}
          />
          <AddConnectionDialog open={adding} onOpenChange={setAdding} view={v} providers={providers} />
          <Sheet open={sheetOpen && Boolean(managed)} onOpenChange={setSheetOpen}>
            <SheetContent className="w-full gap-0 p-0 sm:max-w-xl" onOpenAutoFocus={(e) => e.preventDefault()}>
              {managed && (
                <ManageConnection
                  key={managed.id}
                  connection={managed}
                  provider={providerOf(providers, managed)}
                  providers={providers}
                  selection={v.selection}
                  onChooseModel={() => {
                    setSheetOpen(false);
                    setChange({ connectionId: managed.id });
                  }}
                  onRemoved={() => setSheetOpen(false)}
                />
              )}
            </SheetContent>
          </Sheet>
        </>
      )}
    </>
  );
}
