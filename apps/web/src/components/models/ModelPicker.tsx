/**
 * "Choose a model": search by model, id, provider or connection; filter by provider; models grouped
 * by connection with recommended ones first (or cheapest first for quick decisions); image and
 * thinking icons with tooltips; the current model is checked. Keyboard: arrows, Home/End, Enter (cmdk).
 */
import { Check, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Kbd } from "@/components/ui/kbd";
import type { CatalogModel, ModelConnection, ModelSelection, ProviderEntry } from "@/lib/api.ts";
import { STATUS_TEXT, type SortMode, formatContext, groupModels, providerChips } from "@/lib/models.ts";
import { Badge, Button, cn } from "../ui.tsx";
import { EvalScore } from "../ChatModel.tsx";
import { Capabilities, PriceText, ProviderMark, evalFor, useEvals } from "./shared.tsx";

const SEP = "\u0000";
const keyOf = (connectionId: string, model: string) => `${connectionId}${SEP}${model}`;

export interface PickerProps {
  connections: ModelConnection[];
  providers: ProviderEntry[] | undefined;
  /** The model shown as current (checked). */
  current?: { connectionId: string; model: string } | null;
  selection?: ModelSelection | null;
  mode?: SortMode;
  /** Restrict to one connection (the fast model must come from the main model's connection). */
  connectionId?: string;
  onChoose: (connection: ModelConnection, model: CatalogModel) => void;
  onAddConnection?: () => void;
  autoFocus?: boolean;
}

/** The searchable, grouped list (no dialog chrome), so it can sit in a dialog or a setup step. */
export function ModelList({ connections, providers, current, selection, mode = "recommended", connectionId, onChoose, onAddConnection, autoFocus = true }: PickerProps) {
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("all");
  const currentKey = current ? keyOf(current.connectionId, current.model) : "";
  const [active, setActive] = useState(currentKey);
  const listRef = useRef<HTMLDivElement>(null);
  const evals = useEvals();
  const scoped = connectionId ? connections.filter((c) => c.id === connectionId) : connections;
  const chips = providerChips(scoped, providers);
  const groups = useMemo(() => groupModels(scoped, providers, { query, provider, mode, selection }), [scoped, providers, query, provider, mode, selection]);
  const total = groups.reduce((n, g) => n + g.models.length, 0);

  // Bring the current model into view when the list opens.
  useEffect(() => {
    const t = setTimeout(() => listRef.current?.querySelector('[cmdk-item][data-selected="true"]')?.scrollIntoView({ block: "center" }), 30);
    return () => clearTimeout(t);
  }, []);

  return (
    <Command shouldFilter={false} value={active} onValueChange={setActive} loop className="bg-transparent">
      <CommandInput autoFocus={autoFocus} value={query} onValueChange={setQuery} placeholder="Search by model, provider or connection…" className="h-11" aria-label="Search models" />
      {chips.length > 1 && (
        <div role="group" aria-label="Filter by provider" className="flex gap-1.5 overflow-x-auto border-b px-3 py-2 [scrollbar-width:none]">
          {[{ id: "all", label: "All", count: scoped.reduce((n, c) => n + c.models.length, 0) }, ...chips].map((c) => (
            <button
              key={c.id}
              type="button"
              aria-pressed={provider === c.id}
              onClick={() => setProvider(c.id)}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
                provider === c.id ? "border-foreground/20 bg-foreground text-background" : "bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              {c.label}
              <span className={cn("tabular text-[11px]", provider === c.id ? "text-background/70" : "text-muted-foreground/80")}>{c.count}</span>
            </button>
          ))}
        </div>
      )}
      <CommandList ref={listRef} className="max-h-[min(60vh,520px)] scroll-pt-9 pb-1">
        <CommandEmpty className="px-6 py-10 text-center text-[13px] text-muted-foreground">No model matches “{query}”. Try a provider name, or a shorter word.</CommandEmpty>
        {groups.map((g) => {
          const st = STATUS_TEXT[g.connection.status];
          return (
            <CommandGroup
              key={g.connection.id}
              className="[&_[cmdk-group-heading]]:sticky [&_[cmdk-group-heading]]:top-0 [&_[cmdk-group-heading]]:z-10 [&_[cmdk-group-heading]]:bg-background"
              heading={
                <span className="flex min-w-0 items-center gap-2">
                  <ProviderMark provider={g.connection.provider} label={g.providerLabel} size="sm" />
                  <span className="truncate font-medium text-foreground">{g.connection.label}</span>
                  {g.connection.label !== g.providerLabel && <span className="hidden truncate sm:inline">{g.providerLabel}</span>}
                  {g.selected && <Check className="size-3.5 shrink-0 text-foreground" aria-label="Current connection" />}
                  {g.connection.status !== "ok" && (
                    <span className={cn("shrink-0", st.tone === "bad" ? "text-danger" : st.tone === "warn" ? "text-warning" : "")}>· {st.text}</span>
                  )}
                  <span className="tabular ml-auto shrink-0 font-normal">{g.models.length}</span>
                </span>
              }
            >
              {g.models.map((m) => {
                const k = keyOf(g.connection.id, m.id);
                const isCurrent = k === currentKey;
                const ctx = formatContext(m.contextWindow);
                const ev = evalFor(evals, m.id);
                return (
                  <CommandItem key={k} value={k} onSelect={() => onChoose(g.connection, m)} className="gap-3 rounded-md px-2 py-2" aria-current={isCurrent || undefined}>
                    <span className="grid size-4 shrink-0 place-items-center">{isCurrent && <Check className="size-4 text-foreground" />}</span>
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className={cn("min-w-0 truncate text-sm", isCurrent ? "font-semibold" : "font-medium")}>{m.name}</span>
                        {m.recommended === (mode === "cheap" ? "fast" : "main") && <Badge tone="accent">Recommended</Badge>}
                        {mode !== "cheap" && m.recommended === "fast" && <Badge>Fast</Badge>}
                      </span>
                      <span className="block truncate font-mono text-[11px] text-muted-foreground">{m.id}</span>
                    </span>
                    {ev && <EvalScore r={ev} className="hidden lg:inline-flex" />}
                    <Capabilities model={m} className="hidden sm:inline-flex" />
                    <span className="tabular hidden w-12 shrink-0 text-right text-xs text-muted-foreground sm:block">{ctx ?? ""}</span>
                    <PriceText model={m} className="w-[5.5rem] shrink-0 text-right text-xs" />
                  </CommandItem>
                );
              })}
            </CommandGroup>
          );
        })}
      </CommandList>
      <div className="flex items-center justify-between gap-3 border-t px-3 py-2 text-xs text-muted-foreground">
        <span className="hidden items-center gap-1.5 sm:flex">
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> move <Kbd>↵</Kbd> choose <Kbd>Esc</Kbd> close
          <span className="tabular ml-2">{total} models · $ per 1M tokens in / out</span>
        </span>
        <span className="tabular sm:hidden">{total} models · $ per 1M in / out</span>
        {onAddConnection && (
          <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onAddConnection}>
            <Plus className="size-3.5" /> Add connection
          </Button>
        )}
      </div>
    </Command>
  );
}

/** The picker in a dialog. */
export function ModelPickerDialog({
  open,
  onOpenChange,
  title = "Choose a model",
  description,
  ...props
}: PickerProps & { open: boolean; onOpenChange: (open: boolean) => void; title?: string; description?: string }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="border-b px-4 pt-4 pb-3 text-left">
          <DialogTitle className="text-base">{title}</DialogTitle>
          <DialogDescription className="text-[13px]">{description ?? "Grouped by connection, recommended first. Prices are per million input / output tokens."}</DialogDescription>
        </DialogHeader>
        {open && <ModelList {...props} />}
      </DialogContent>
    </Dialog>
  );
}
