/** Small shared pieces for the Models screens: data hooks, provider tile, capability icons, price text. */
import { useQuery } from "@tanstack/react-query";
import { Brain, Image as ImageIcon, Server } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type CatalogModel, type ChatModelView, type EvalResult, type ModelConnection, type ProviderEntry, api, modelsApi } from "@/lib/api.ts";
import { formatContext, formatPrice } from "@/lib/models.ts";
import { cn } from "../ui.tsx";

export const useCatalog = () =>
  useQuery({ queryKey: ["models-catalog"], queryFn: modelsApi.catalog, staleTime: Number.POSITIVE_INFINITY, select: (d) => d.providers });
export const useModelsView = () => useQuery({ queryKey: ["models"], queryFn: modelsApi.view });

/**
 * Steward's own eval pass rates per Claude model, from the chat-model route (when the server still
 * offers it). Empty map when there are no results or the route is gone.
 */
export function useEvals(): Map<string, EvalResult> {
  const q = useQuery({ queryKey: ["chat-model"], queryFn: () => api.get<ChatModelView>("/api/config/chat-model"), retry: false });
  const out = new Map<string, EvalResult>();
  for (const t of q.data?.tiers ?? []) if (t.eval) out.set(t.model, t.eval);
  return out;
}
/** Eval results are keyed by Claude model id; Bedrock/OpenRouter ids carry a prefix. */
export const evalFor = (evals: Map<string, EvalResult>, id: string) => evals.get(id) ?? evals.get(id.replace(/^(?:[a-z-]+\/|(?:[a-z]{2,6}\.)?anthropic\.)/, ""));

const LOCAL = new Set(["ollama", "openai-compatible"]);

/** A neutral tile with the provider's initial (no brand logos), or a server glyph for local models. */
export function ProviderMark({ provider, label, size = "md", className }: { provider: string; label?: string; size?: "sm" | "md" | "lg"; className?: string }) {
  const dims = size === "sm" ? "size-5 text-[10px] rounded" : size === "lg" ? "size-10 text-sm rounded-md" : "size-8 text-xs rounded-md";
  const initial = (label ?? provider).replace(/[^A-Za-z0-9]/g, "").slice(0, 1).toUpperCase() || "?";
  return (
    <span aria-hidden className={cn("grid shrink-0 place-items-center border bg-background font-semibold text-foreground/80 shadow-xs", dims, className)}>
      {LOCAL.has(provider) ? <Server className={size === "sm" ? "size-3" : "size-4"} strokeWidth={1.75} /> : initial}
    </span>
  );
}

function Cap({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={-1} aria-label={label} className="grid size-5 place-items-center rounded text-muted-foreground hover:text-foreground">
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** Image input and thinking icons, each with a tooltip. */
export function Capabilities({ model, className }: { model: CatalogModel; className?: string }) {
  const image = model.input.includes("image");
  if (!image && !model.reasoning) return null;
  return (
    <span className={cn("inline-flex items-center gap-0.5", className)}>
      {image && (
        <Cap label="Understands images">
          <ImageIcon className="size-3.5" strokeWidth={1.75} />
        </Cap>
      )}
      {model.reasoning && (
        <Cap label="Can think before answering">
          <Brain className="size-3.5" strokeWidth={1.75} />
        </Cap>
      )}
    </span>
  );
}

/** "$4 / $20" (tabular), "Free" or "Unknown". */
export function PriceText({ model, className }: { model: Pick<CatalogModel, "price" | "free" | "plan">; className?: string }) {
  const p = formatPrice(model.price, model.free, model.plan);
  return (
    <span
      className={cn("tabular whitespace-nowrap", p === "Free" ? "text-success" : p === "Unknown" || model.plan ? "text-muted-foreground" : "text-foreground", className)}
      title={model.plan ? "Counts toward your ChatGPT plan's limits, not an API bill" : p === "Unknown" ? "No price in the catalog" : "USD per 1M input / output tokens"}
    >
      {p}
    </span>
  );
}

/** "200K context · images · thinking" as plain text, for summaries. */
export function modelFacts(m: CatalogModel): string {
  return [formatContext(m.contextWindow) && `${formatContext(m.contextWindow)} context`, m.input.includes("image") && "images", m.reasoning && "thinking"].filter(Boolean).join(" · ");
}

export const providerOf = (providers: ProviderEntry[] | undefined, c: ModelConnection | undefined) => (c ? providers?.find((p) => p.id === c.provider) : undefined);
