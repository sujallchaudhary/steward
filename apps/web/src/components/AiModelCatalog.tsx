import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { type ConfigSection, type EmbeddingsCatalog, type KeyFrom, type VoiceCatalog, api } from "../lib/api.ts";
import { EnvLock, SaveHint, SettingField, SettingsCard, useConfig } from "./ConfigForm.tsx";
import { Badge, Button, ErrorNote, Input, cn } from "./ui.tsx";

const OFF = "off";
const OTHER = "__other__";

interface ProviderRow {
  id: string;
  label: string;
  privacy: string;
  needsKey: boolean;
  defaultModel: string;
  openModelList?: boolean;
  freeTier?: string;
}
interface ModelRow {
  id: string;
  label: string;
  price: string;
  meta?: string;
  notes?: string;
  tag?: { text: string; tone: "accent" | "warn" | "neutral" };
}

/** $0.02, $0.10, $0.0043: trailing zeros trimmed, but always cents. */
const usd = (n: number, digits: number) => {
  const [whole, frac = ""] = n.toFixed(digits).split(".");
  return `$${whole}.${frac.replace(/0+$/, "").padEnd(2, "0")}`;
};

/** "Uses your OpenAI connection key" and friends, for the provider that's saved now. */
function KeyHint({ provider, keyFrom, needsKey, saved }: { provider: ProviderRow; keyFrom?: KeyFrom; needsKey: boolean; saved: boolean }) {
  if (!needsKey) return null;
  const text = !saved
    ? `After saving, add your ${provider.label} key under Configuration, or leave it empty to reuse the key of your ${provider.label} model connection.`
    : keyFrom === "connection"
      ? `Uses your ${provider.label} connection key.`
      : keyFrom === "own"
        ? "Uses the key saved under Configuration."
        : `Needs a key: add one under Configuration, or connect ${provider.label} as a model provider to reuse its key.`;
  return (
    <p className={cn("flex items-start gap-1.5 text-xs leading-relaxed", saved && keyFrom === "none" ? "text-warning" : "text-muted-foreground")}>
      <KeyRound className="mt-0.5 size-3.5 shrink-0" />
      {text}
    </p>
  );
}

/**
 * Pick a provider, then one of its models from the catalog (price and notes shown); saves
 * `provider` + `model` of a settings section. Keys stay in the section's Configuration form.
 */
function CatalogPicker({
  section,
  title,
  description,
  providers,
  models,
  current,
  status,
  hint,
}: {
  section: ConfigSection;
  title: string;
  description: ReactNode;
  providers: ProviderRow[];
  models: (provider: string) => ModelRow[];
  current: { provider: string; modelId?: string; keyFrom?: KeyFrom } | null;
  status?: ReactNode;
  hint: ReactNode;
}) {
  const qc = useQueryClient();
  const { data: config } = useConfig();
  const fields = config?.sections[section] ?? [];
  const providerField = fields.find((f) => f.key === "provider");
  const modelField = fields.find((f) => f.key === "model");
  const savedProvider = String(providerField?.value ?? OFF);
  const savedModel = modelField?.value ? String(modelField.value) : "";
  const locked = providerField?.source === "env" || modelField?.source === "env";

  const initialProvider = providers.some((p) => p.id === savedProvider) ? savedProvider : current && providers.some((p) => p.id === current.provider) ? current.provider : OFF;
  const [provider, setProvider] = useState(initialProvider);
  const [model, setModel] = useState("");
  const [other, setOther] = useState("");
  useEffect(() => {
    setProvider(initialProvider);
    const p = providers.find((x) => x.id === initialProvider);
    const m = savedModel || current?.modelId || p?.defaultModel || "";
    const listed = models(initialProvider).some((x) => x.id === m);
    setModel(listed || !m ? m : OTHER);
    setOther(listed ? "" : m);
    // Reset when the saved settings change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedProvider, savedModel, current?.provider, current?.modelId]);

  const save = useMutation({
    mutationFn: (values: Record<string, string | null>) => api.put(`/api/config/${section}`, { values }),
    onSuccess: () => qc.invalidateQueries(),
  });

  const p = providers.find((x) => x.id === provider);
  const list = models(provider);
  const chosen = model === OTHER ? other.trim() : model;
  // "auto" (embeddings) is shown as the provider it resolves to.
  const savedEffective = providers.some((x) => x.id === savedProvider) ? savedProvider : (current?.provider ?? OFF);
  const savedModelEffective = current?.provider === provider ? current.modelId : undefined;
  const pending = provider !== savedEffective || (provider !== OFF && chosen !== "" && chosen !== savedModelEffective);
  const pick = (id: string) => {
    setProvider(id);
    const d = providers.find((x) => x.id === id)?.defaultModel ?? "";
    setModel(d && models(id).some((m) => m.id === d) ? d : d ? OTHER : "");
    setOther(models(id).some((m) => m.id === d) ? "" : d);
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!pending) return;
        save.mutate(provider === OFF ? { provider: OFF, model: null } : { provider, model: chosen || null });
      }}
    >
      <SettingsCard
        title={
          <span className="flex items-center gap-2">
            {title} {locked && <EnvLock name={providerField?.source === "env" ? providerField.env : (modelField?.env ?? "")} />}
          </span>
        }
        description={description}
        bodyClassName="p-0"
        footer={
          <>
            <SaveHint saved={save.isSuccess && !pending} savedText="Saved. Applied without a restart.">
              {hint}
            </SaveHint>
            <Button type="submit" variant="primary" size="sm" loading={save.isPending} disabled={!pending || locked}>
              Save
            </Button>
          </>
        }
      >
        {status && <div className="border-b px-5 py-4">{status}</div>}
        <fieldset disabled={locked} className={cn("flex flex-col gap-4 px-5 pt-4 pb-5", locked && "opacity-60")}>
          <SettingField label="Provider" htmlFor={`${section}-catalog-provider`}>
            <Select value={provider} onValueChange={pick} disabled={locked}>
              <SelectTrigger id={`${section}-catalog-provider`} className="w-full">
                <SelectValue placeholder="Choose…" />
              </SelectTrigger>
              <SelectContent>
                {providers.map((x) => (
                  <SelectItem key={x.id} value={x.id}>
                    {x.label}
                  </SelectItem>
                ))}
                <SelectItem value={OFF}>Off</SelectItem>
              </SelectContent>
            </Select>
          </SettingField>
          {p && (
            <>
              <div className="flex flex-col gap-1.5">
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {p.privacy}
                  {p.freeTier ? ` ${p.freeTier}.` : ""}
                </p>
                <KeyHint provider={p} keyFrom={current?.provider === p.id ? current.keyFrom : undefined} needsKey={p.needsKey} saved={savedProvider === p.id || current?.provider === p.id} />
              </div>
              <RadioGroup value={model} onValueChange={setModel} disabled={locked} className="gap-2" aria-label="Model">
                {list.map((m) => (
                  <label
                    key={m.id}
                    htmlFor={`${section}-model-${m.id}`}
                    className={cn("flex cursor-pointer items-start gap-3 rounded-md border bg-card px-3.5 py-3 transition-colors hover:bg-muted/40", model === m.id && "border-foreground/30 bg-muted/40 ring-1 ring-foreground/10")}
                  >
                    <RadioGroupItem id={`${section}-model-${m.id}`} value={m.id} className="mt-0.5" />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[13px] text-foreground">{m.id}</span>
                        {m.tag && <Badge tone={m.tag.tone}>{m.tag.text}</Badge>}
                      </span>
                      <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">{[m.label !== m.id ? m.label : "", m.meta, m.notes].filter(Boolean).join(" · ")}</span>
                    </span>
                    <span className="tabular shrink-0 pt-px text-right text-xs font-medium text-foreground">{m.price}</span>
                  </label>
                ))}
                {p.openModelList || !list.length ? (
                  <label
                    htmlFor={`${section}-model-other`}
                    className={cn("flex cursor-pointer items-start gap-3 rounded-md border bg-card px-3.5 py-3 transition-colors hover:bg-muted/40", model === OTHER && "border-foreground/30 bg-muted/40 ring-1 ring-foreground/10")}
                  >
                    <RadioGroupItem id={`${section}-model-other`} value={OTHER} className="mt-0.5" />
                    <span className="min-w-0 flex-1">
                      <span className="text-sm font-medium text-foreground">Other model</span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">Any model your server serves. Set a price override under Configuration if it isn&apos;t free.</span>
                      {model === OTHER && (
                        <Input className="mt-2 font-mono text-[13px]" autoComplete="off" spellCheck={false} placeholder="model id" aria-label="Model id" value={other} onChange={(e) => setOther(e.target.value)} />
                      )}
                    </span>
                  </label>
                ) : null}
              </RadioGroup>
            </>
          )}
          <ErrorNote error={save.error} />
        </fieldset>
      </SettingsCard>
    </form>
  );
}

/** Indexing progress for the current embedding model, with "Re-index now". */
function IndexStatus({ current }: { current: NonNullable<EmbeddingsCatalog["current"]> }) {
  const qc = useQueryClient();
  const reindex = useMutation({ mutationFn: () => api.post("/api/models/embeddings/reindex"), onSuccess: () => qc.invalidateQueries({ queryKey: ["embeddings-catalog"] }) });
  if (current.provider === "off") return <p className="text-[13px] text-muted-foreground">Off: recall uses keyword search. Pick a provider below to find notes by meaning.</p>;
  const pr = current.progress;
  const pct = pr && pr.total ? Math.round((pr.indexed / pr.total) * 100) : 100;
  const done = pr ? pr.indexed >= pr.total : false;
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="min-w-0 text-[13px] text-foreground">
          <span className="font-medium">{current.label ?? current.modelId}</span>
          <span className="text-muted-foreground">
            {current.dims ? ` · ${current.dims} dims` : ""}
            {current.pricePerMTokens !== undefined ? ` · ${current.pricePerMTokens === 0 ? "free" : `${usd(current.pricePerMTokens, 3)}/1M tokens`}` : ""}
          </span>
        </p>
        {pr && (
          <span className="tabular text-xs text-muted-foreground">
            {pr.indexed.toLocaleString()} / {pr.total.toLocaleString()} indexed
          </span>
        )}
      </div>
      {current.error ? (
        <p className="text-xs text-warning">{current.error}</p>
      ) : pr ? (
        <>
          <Progress value={pct} className="h-1.5 bg-muted" aria-label={`Indexed ${pct}%`} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={cn("text-xs", pr.error || pr.paused ? "text-warning" : "text-muted-foreground")}>
              {pr.error
                ? `Indexing stopped: ${pr.error}`
                : pr.paused
                  ? "Paused: today's background allowance is used up. It continues tomorrow (or raise the allowance in Settings)."
                  : pr.running
                    ? "Re-indexing in the background. Search uses keywords plus what's indexed so far."
                    : done
                      ? "Up to date. New notes are indexed every 10 minutes."
                      : "Waiting for the next indexing run (every 10 minutes)."}
            </p>
            {!done && !pr.running && (
              <Button type="button" size="sm" onClick={() => reindex.mutate()} loading={reindex.isPending}>
                <RefreshCw className="size-3.5" /> Index now
              </Button>
            )}
          </div>
        </>
      ) : null}
      <ErrorNote error={reindex.error} />
    </div>
  );
}

/** Semantic memory: provider and embedding model from the catalog, plus indexing progress. */
export function EmbeddingModelPicker() {
  const { data, error } = useQuery({
    queryKey: ["embeddings-catalog"],
    queryFn: () => api.get<EmbeddingsCatalog>("/api/models/embeddings-catalog"),
    refetchInterval: (q) => {
      const pr = q.state.data?.current?.progress;
      return pr && (pr.running || (pr.indexed < pr.total && !pr.paused && !pr.error)) ? 3000 : false;
    },
  });
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  return (
    <CatalogPicker
      section="embeddings"
      title="Embedding model"
      description="Every provider and model Steward supports, with its price per million tokens of note text. Pick one, then add its key under Configuration (or reuse a model connection's key)."
      providers={data.providers}
      models={(id) =>
        data.models
          .filter((m) => m.provider === id)
          .map((m) => ({
            id: m.id,
            label: m.label,
            price: m.pricePerMTokens === 0 ? "Free" : `${usd(m.pricePerMTokens, 3)} / 1M`,
            meta: `${m.dims} dims${m.dimsVia === "native" ? " (fixed)" : ""} · ${m.maxInputTokens >= 1000 ? `${Math.round(m.maxInputTokens / 1000)}K` : m.maxInputTokens} tokens max`,
            notes: m.notes,
            tag: m.recommended ? { text: "Recommended", tone: "accent" as const } : m.legacy ? { text: "Older", tone: "neutral" as const } : undefined,
          }))
      }
      current={data.current}
      status={data.current ? <IndexStatus current={data.current} /> : undefined}
      hint="Switching model re-indexes your notes in the background; vectors of different models never mix."
    />
  );
}

/** Voice notes: provider and transcription model from the catalog. */
export function VoiceModelPicker() {
  const { data, error } = useQuery({ queryKey: ["voice-catalog"], queryFn: () => api.get<VoiceCatalog>("/api/models/voice-catalog") });
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  const c = data.current;
  return (
    <CatalogPicker
      section="voice"
      title="Transcription model"
      description="Every speech-to-text provider and model Steward supports, priced per audio minute. Pick one, then add its key under Configuration (or reuse a model connection's key)."
      providers={data.providers}
      models={(id) =>
        data.models
          .filter((m) => m.provider === id)
          .map((m) => ({
            id: m.id,
            label: m.label,
            price: m.pricePerMinute === 0 ? "Free" : `${usd(m.pricePerMinute, m.pricePerMinute < 0.001 ? 5 : 4)} / min`,
            meta: m.minBilledSeconds ? `billed ${m.minBilledSeconds} s minimum` : undefined,
            notes: m.notes,
            tag: m.recommended ? { text: "Recommended", tone: "accent" as const } : m.deprecated ? { text: `Ends ${m.deprecated}`, tone: "warn" as const } : undefined,
          }))
      }
      current={c}
      status={
        c && c.provider !== "off" ? (
          <p className="text-[13px]">
            <span className="font-medium text-foreground">{c.label ?? c.modelId}</span>
            <span className="text-muted-foreground">{c.pricePerMinute !== undefined ? ` · ${c.pricePerMinute === 0 ? "free" : `${usd(c.pricePerMinute, 4)}/min`}` : ""}</span>
            {c.error && <span className="mt-1 block text-xs text-warning">{c.error}</span>}
          </p>
        ) : undefined
      }
      hint="Audio is transcribed and discarded; only the text is kept."
    />
  );
}
