import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock } from "lucide-react";
import { useEffect, useState } from "react";
import { type ChatModelView, type EvalResult, api } from "../lib/api.ts";
import { Button, ErrorNote, Input, cn } from "./ui.tsx";

const CUSTOM = "__custom__";

function evalLine(r: EvalResult | null) {
  if (!r) return "Evals: not measured yet. Run npm run eval";
  return `Evals: ${r.passed}/${r.total} passed (${Math.round((r.passed / r.total) * 100)}%)${r.at ? ` · ${r.at.slice(0, 10)}` : ""}`;
}

function EnvLock({ name }: { name: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-stone-200/70 px-1.5 py-px text-[10.5px] font-normal text-stone-600 dark:bg-stone-800 dark:text-stone-400" title="Remove it from the server environment to manage it here">
      <Lock className="size-2.5" /> set by {name}
    </span>
  );
}

/** Chat model tier (Claude providers) and the experimental deferred-tools toggle, on the Claude connector card. */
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

  return (
    <form
      className="mt-4 space-y-3 rounded-xl bg-stone-50 p-4 ring-1 ring-inset ring-[var(--hairline)] dark:bg-stone-900/60"
      onSubmit={(e) => {
        e.preventDefault();
        if (pending) save.mutate(patch);
      }}
    >
      <fieldset disabled={modelDisabled} className={cn(modelDisabled && "opacity-60")}>
        <legend className="mb-1 flex items-center gap-1.5 text-[12.5px] font-medium text-stone-700 dark:text-stone-300">
          Chat model {data.modelLocked && <EnvLock name={data.env.model} />}
        </legend>
        {!data.applies && (
          <p className="mb-2 text-[11.5px] text-stone-500 dark:text-stone-400">
            Applies to Claude providers only. With your current provider, chat uses the Main model under Settings.
          </p>
        )}
        <div className="space-y-1.5">
          {data.tiers.map((t) => (
            <label key={t.model} className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 hover:bg-stone-100 dark:hover:bg-stone-800/60">
              <input type="radio" name="chat-model" className="mt-1" value={t.model} checked={choice === t.model} onChange={() => setChoice(t.model)} />
              <span className="min-w-0">
                <span className="block text-sm font-medium">{t.label}</span>
                <span className="block text-[11.5px] text-stone-500 dark:text-stone-400">{t.hint}</span>
                <span className="block text-[11.5px] text-stone-500 dark:text-stone-400">{evalLine(t.eval)}</span>
              </span>
            </label>
          ))}
          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-1.5 hover:bg-stone-100 dark:hover:bg-stone-800/60">
            <input type="radio" name="chat-model" className="mt-1" value={CUSTOM} checked={choice === CUSTOM} onChange={() => setChoice(CUSTOM)} />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">Custom model id</span>
              {choice === CUSTOM && (
                <>
                  <Input className="mt-1.5" autoComplete="off" spellCheck={false} placeholder="a Claude model id" value={custom} onChange={(e) => setCustom(e.target.value)} />
                  <span className="mt-1 block text-[11.5px] text-stone-500 dark:text-stone-400">{evalLine(data.customEval)}</span>
                </>
              )}
            </span>
          </label>
        </div>
        <p className="mt-2 text-[11.5px] leading-relaxed text-stone-500 dark:text-stone-400">
          Switching models starts a fresh prompt cache: the next reply pays a one-time cache write, then cost per message settles. Compare on the Usage page.
        </p>
      </fieldset>

      <div className={cn(!(data.deferAvailable && !data.deferLocked) && "opacity-60")}>
        <label className="flex cursor-pointer items-start gap-2.5">
          <input type="checkbox" className="mt-1" checked={defer} disabled={!data.deferAvailable || data.deferLocked} onChange={(e) => setDefer(e.target.checked)} />
          <span>
            <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-stone-700 dark:text-stone-300">
              Load rarely used tools on demand (experimental) {data.deferLocked && <EnvLock name={data.env.deferTools} />}
            </span>
            <span className="block text-[11.5px] leading-relaxed text-stone-500 dark:text-stone-400">
              {data.deferAvailable
                ? "About 25 everyday tools stay loaded; Claude searches for the rest when needed. Keep it only if npm run eval -- --defer-tools holds the pass rate and cost per message drops."
                : "Claude API only."}
            </span>
            {data.deferAvailable && (
              <span className="block text-[11.5px] text-stone-500 dark:text-stone-400">
                With deferred tools: {evalLine(data.tiers.find((t) => t.model === data.model)?.evalDeferred ?? null)}
              </span>
            )}
          </span>
        </label>
      </div>

      <div className="flex items-center gap-3 pt-1">
        <Button type="submit" variant="primary" size="sm" loading={save.isPending} disabled={!pending}>
          Save
        </Button>
        {save.isSuccess && !pending && <span className="text-xs text-emerald-700 dark:text-emerald-400">Saved. Applies from the next message.</span>}
      </div>
      <ErrorNote error={save.error} />
    </form>
  );
}
