/**
 * Manage one connection: status with the provider's reason, Reconnect (paste the key again), its
 * fields (secrets write-only), Reload models, choose a model from it, and Remove.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, RefreshCw, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { type ModelConnection, type ModelSelection, type ProviderEntry, modelsApi } from "@/lib/api.ts";
import { STATUS_TEXT, modelName, needsAttention } from "@/lib/models.ts";
import { relative } from "@/lib/format.ts";
import { SettingField, SettingsCard } from "../ConfigForm.tsx";
import { Badge, Button, ErrorNote, Input, StatusDot } from "../ui.tsx";
import { ConnectionFields } from "./AddConnection.tsx";
import { ChatGptPlanCard, ManageUsageLink } from "./ChatGpt.tsx";
import { ProviderMark } from "./shared.tsx";

const invalidate = (qc: ReturnType<typeof useQueryClient>) => qc.invalidateQueries({ predicate: (q) => ["models", "setup", "connectors"].includes(String(q.queryKey[0])) });

export function ManageConnection({
  connection: c,
  provider,
  providers,
  selection,
  onChooseModel,
  onRemoved,
}: {
  connection: ModelConnection;
  provider: ProviderEntry | undefined;
  providers: ProviderEntry[] | undefined;
  selection: ModelSelection | null;
  onChooseModel: () => void;
  onRemoved: () => void;
}) {
  const qc = useQueryClient();
  const [label, setLabel] = useState(c.label);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries((provider?.fields ?? []).map((f) => [f.key, f.type === "secret" ? "" : (c.fields[f.key] ?? "")])));
  const [confirm, setConfirm] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const save = useMutation({
    mutationFn: () =>
      modelsApi.updateConnection(c.id, {
        label: label.trim() && label.trim() !== c.label ? label.trim() : undefined,
        // Empty secrets mean "keep the saved one".
        fields: Object.fromEntries(Object.entries(values).filter(([k, v]) => provider?.fields.find((f) => f.key === k)?.type !== "secret" || v.trim())),
      }),
    onSuccess: () => {
      setValues((v) => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, provider?.fields.find((f) => f.key === k)?.type === "secret" ? "" : x])));
      void invalidate(qc);
    },
  });
  const reload = useMutation({ mutationFn: () => modelsApi.reload(c.id), onSettled: () => invalidate(qc) });
  const remove = useMutation({
    mutationFn: () => modelsApi.remove(c.id),
    onSuccess: () => {
      void invalidate(qc);
      onRemoved();
    },
  });
  const st = STATUS_TEXT[c.status];
  const isSelected = selection?.connectionId === c.id;
  const chatgpt = c.provider === "chatgpt";
  const reconnect = () => {
    const input = formRef.current?.querySelector<HTMLInputElement>('input[type="password"]');
    input?.focus();
    input?.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  return (
    <>
      <SheetHeader className="gap-3 border-b px-6 py-5">
        <div className="flex items-center gap-3 pr-8">
          <ProviderMark provider={c.provider} label={provider?.label} size="lg" />
          <div className="min-w-0">
            <SheetTitle className="truncate text-base tracking-tight">{c.label}</SheetTitle>
            <div className="mt-0.5 flex flex-wrap items-center gap-2">
              <StatusDot tone={st.tone}>{st.text}</StatusDot>
              {c.label !== provider?.label && provider && <span className="text-xs text-muted-foreground">· {provider.label}</span>}
              {isSelected && <Badge tone="accent">In use</Badge>}
            </div>
          </div>
        </div>
        <SheetDescription className="text-[13px] leading-relaxed">{provider?.blurb ?? "A model connection."}</SheetDescription>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" onClick={onChooseModel} disabled={!c.models.length}>
            Choose a model from here
          </Button>
          {(provider?.accountModels ?? true) && (
            <Button size="sm" onClick={() => reload.mutate()} loading={reload.isPending} title="List the models this account can use again">
              {!reload.isPending && <RefreshCw className="size-3.5" />} Reload models
            </Button>
          )}
        </div>
      </SheetHeader>

      <div className="flex-1 space-y-5 overflow-y-auto px-6 py-6">
        {needsAttention(c) && (
          <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-danger/25 bg-danger/5 px-4 py-3 text-[13px]">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-danger">Needs attention</p>
              <p className="mt-0.5 break-words text-muted-foreground">{c.error ?? (c.status === "needs_key" ? "Add a key to use this connection." : "The last request failed.")}</p>
              {!c.lockedByEnv && !chatgpt && (
                <Button size="sm" className="mt-2.5" onClick={reconnect}>
                  Reconnect
                </Button>
              )}
            </div>
          </div>
        )}
        {c.status === "usage_limit" && (
          <div role="status" className="flex items-start gap-2.5 rounded-lg border border-warning/30 bg-warning/5 px-4 py-3 text-[13px]">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-foreground">Usage limit reached</p>
              <p className="mt-0.5 text-muted-foreground">Your ChatGPT plan, or the limit you set for Steward, is used up for now. Steward paused requests on it and didn't switch to another billing path.</p>
              <ManageUsageLink className="mt-2 text-[13px]" />
            </div>
          </div>
        )}
        {chatgpt && <ChatGptPlanCard connection={c} />}
        {reload.isSuccess && (
          <p className="flex items-center gap-1.5 text-[13px] text-success">
            <CheckCircle2 className="size-4" /> Reloaded: {reload.data.models.length} models.
          </p>
        )}
        <ErrorNote error={reload.error} />

        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 rounded-lg border px-4 py-3 text-[13px]">
          <dt className="text-muted-foreground">Models</dt>
          <dd className="text-foreground">
            {c.models.length} {c.modelsSource === "account" ? "listed by your account" : "from Steward's catalog"}
          </dd>
          {isSelected && selection && (
            <>
              <dt className="text-muted-foreground">In use</dt>
              <dd className="min-w-0 text-foreground">
                {modelName(c, selection.model)} · quick work on {modelName(c, selection.fastModel)}
              </dd>
            </>
          )}
          {c.checkedAt && (
            <>
              <dt className="text-muted-foreground">Last checked</dt>
              <dd className="text-foreground">{relative(c.checkedAt)}</dd>
            </>
          )}
          {provider && (
            <>
              <dt className="text-muted-foreground">Features</dt>
              <dd className="text-foreground">
                {[provider.features.caching && "Prompt caching", provider.features.webSearch && "Built-in web search", provider.features.vision && "Images"].filter(Boolean).join(" · ") || "Text chat"}
              </dd>
            </>
          )}
        </dl>

        {provider && !chatgpt && (
          <form
            ref={formRef}
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
          >
            <SettingsCard
              title="Connection"
              description={c.lockedByEnv ? "Set in the server environment. Change it there." : "Keys are write-only: leave a key empty to keep the saved one."}
              footer={
                c.lockedByEnv ? undefined : (
                  <>
                    <span className="min-w-0 flex-1">{save.isSuccess ? <span className="text-success">Saved.</span> : "Saving checks the key with the provider."}</span>
                    <Button type="submit" size="sm" variant="primary" loading={save.isPending}>
                      Save
                    </Button>
                  </>
                )
              }
            >
              <fieldset disabled={c.lockedByEnv} className="grid gap-4 disabled:opacity-70">
                <SettingField label="Name" htmlFor={`manage-label-${c.id}`}>
                  <Input id={`manage-label-${c.id}`} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} />
                </SettingField>
                <ConnectionFields provider={provider} values={values} setValues={setValues} existing={c} providers={providers} idPrefix={`manage-${c.id}`} />
              </fieldset>
              {save.error ? (
                <div className="mt-4">
                  <ErrorNote error={save.error} />
                </div>
              ) : null}
            </SettingsCard>
          </form>
        )}

        {!c.lockedByEnv && (
          <section className="flex items-center justify-between gap-4 rounded-lg border border-danger/25 px-5 py-4">
            <div className="min-w-0">
              <p className="text-sm font-medium">Remove connection</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {isSelected ? "It runs your chat model: choose a model from another connection first." : chatgpt ? "Signs Steward out of ChatGPT and deletes the saved sign-in." : "Deletes its saved key. You can add it again any time."}
              </p>
            </div>
            <Button size="sm" variant="danger" onClick={() => setConfirm(true)} loading={remove.isPending}>
              <Trash2 className="size-3.5" /> Remove
            </Button>
          </section>
        )}
        <ErrorNote error={remove.error} />
      </div>

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {c.label}?</AlertDialogTitle>
            <AlertDialogDescription>{chatgpt ? "Steward signs out of ChatGPT (revoking its access), deletes the saved sign-in and stops using your plan." : "Steward deletes its saved key and stops using its models."}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => remove.mutate()}>
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
