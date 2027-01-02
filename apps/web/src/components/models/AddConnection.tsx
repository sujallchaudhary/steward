/**
 * Add connection: a searchable provider list (popular first, then more providers, then local), then
 * the provider's own fields with a link to where the key comes from. While you type a key, a
 * format-only hint (/api/models/key-hint, debounced, no network to the provider) says when it looks
 * like another provider's key. Connecting lists the account's models; errors show the provider's reason.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, ChevronRight, ExternalLink, Info, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ApiError, type FieldSpec, type KeyHint, type ModelConnection, type ProviderEntry, modelsApi } from "@/lib/api.ts";
import { article, debounce, keyHintRequest, providerLabel, providerSections } from "@/lib/models.ts";
import { SettingField } from "../ConfigForm.tsx";
import { Button, ErrorNote, Input, cn } from "../ui.tsx";
import { ChatGptConnect } from "./ChatGpt.tsx";
import { ProviderMark } from "./shared.tsx";

/** The format hint for a key being typed: debounced, and only the latest answer counts. */
export function useKeyHint(provider: ProviderEntry | undefined, apiKey: string, delay = 450): KeyHint | null {
  const [hint, setHint] = useState<KeyHint | null>(null);
  const seq = useRef(0);
  const run = useMemo(
    () =>
      debounce((body: { provider: string; apiKey: string }, n: number) => {
        modelsApi
          .keyHint(body)
          .then((h) => n === seq.current && setHint(h))
          .catch(() => n === seq.current && setHint(null));
      }, delay),
    [delay],
  );
  useEffect(() => {
    const body = keyHintRequest(provider, apiKey);
    const n = ++seq.current;
    setHint(null);
    if (body) run(body, n);
    else run.cancel();
  }, [provider, apiKey, run]);
  useEffect(() => () => run.cancel(), [run]);
  return hint;
}

function ProviderRow({ p, onPick }: { p: ProviderEntry; onPick: () => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={onPick}
        className="group flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <ProviderMark provider={p.id} label={p.label} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{p.label}</span>
          <span className="block truncate text-xs text-muted-foreground">{p.blurb}</span>
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
      </button>
    </li>
  );
}

function ProviderTile({ p, onPick }: { p: ProviderEntry; onPick: () => void }) {
  return (
    <button
      type="button"
      onClick={onPick}
      className="flex min-w-0 items-start gap-3 rounded-lg border bg-card px-3.5 py-3 text-left shadow-xs transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      <ProviderMark provider={p.id} label={p.label} />
      <span className="min-w-0">
        <span className="block text-sm font-medium text-foreground">{p.label}</span>
        <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-muted-foreground">{p.blurb}</span>
      </span>
    </button>
  );
}

/** Step 1: choose a provider. `grid` shows popular providers as tiles (onboarding); `list` is compact (dialog). */
export function ProviderList({ providers, onPick, variant = "list" }: { providers: ProviderEntry[]; onPick: (p: ProviderEntry) => void; variant?: "list" | "grid" }) {
  const [query, setQuery] = useState("");
  const sections = providerSections(providers, query);
  const searching = query.trim().length > 0;
  const popular = sections.find((s) => s.id === "popular");
  const rest = sections.filter((s) => s.id !== "popular");
  const restCount = rest.reduce((n, s) => n + s.items.length, 0);

  const list = (items: ProviderEntry[]) => (
    <ul className="space-y-0.5">
      {items.map((p) => (
        <ProviderRow key={p.id} p={p} onPick={() => onPick(p)} />
      ))}
    </ul>
  );
  const heading = (t: string) => <p className="label px-3 pt-3 pb-1">{t}</p>;

  return (
    <div className="space-y-3">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search providers…" aria-label="Search providers" className="pl-9" autoFocus={variant === "list"} />
      </div>
      {sections.length === 0 ? (
        <p className="px-3 py-8 text-center text-[13px] text-muted-foreground">
          No provider matches “{query}”. Any server that speaks the OpenAI API works with <span className="font-medium text-foreground">OpenAI-compatible server</span>.
        </p>
      ) : variant === "grid" && !searching ? (
        <div className="space-y-3">
          {popular && <div className="grid gap-2.5 sm:grid-cols-2">{popular.items.map((p) => <ProviderTile key={p.id} p={p} onPick={() => onPick(p)} />)}</div>}
          {restCount > 0 && (
            <Collapsible>
              <CollapsibleTrigger className="group flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground hover:text-foreground">
                <ChevronDown className="size-4 transition-transform group-data-[state=open]:rotate-180" />
                More providers and local models <span className="tabular text-xs font-normal">({restCount})</span>
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-2 rounded-lg border bg-card p-1">
                {rest.map((s) => (
                  <div key={s.id}>
                    {heading(s.title)}
                    {list(s.items)}
                  </div>
                ))}
              </CollapsibleContent>
            </Collapsible>
          )}
        </div>
      ) : (
        <div className={cn(variant === "list" && "-mx-1 max-h-[min(58vh,480px)] overflow-y-auto")}>
          {sections.map((s) => (
            <div key={s.id}>
              {heading(s.title)}
              {list(s.items)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function FieldInput({ f, value, onChange, id, lockedHint }: { f: FieldSpec; value: string; onChange: (v: string) => void; id: string; lockedHint?: string }) {
  if (f.type === "select" && f.options?.length)
    return (
      <Select value={value || undefined} onValueChange={onChange}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue placeholder={f.placeholder ?? "Choose…"} />
        </SelectTrigger>
        <SelectContent>
          {f.options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  // A text field with options: the options are suggestions, any value may be typed (e.g. a new AWS region).
  const suggestions = f.type === "text" && f.options?.length ? `${id}-options` : undefined;
  return (
    <>
      <Input
        id={id}
        type={f.type === "secret" ? "password" : f.type === "url" ? "url" : "text"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={lockedHint ?? f.placeholder}
        autoComplete={f.type === "secret" ? "new-password" : "off"}
        spellCheck={false}
        list={suggestions}
        className={cn((f.type === "secret" || f.type === "url") && "font-mono text-[13px] placeholder:font-sans")}
      />
      {suggestions && (
        <datalist id={suggestions}>
          {f.options!.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </datalist>
      )}
    </>
  );
}

/**
 * The provider's fields. Used to add a connection, and (with `existing`) to update one: secrets
 * are write-only, so an empty secret keeps the saved one.
 */
export function ConnectionFields({
  provider,
  values,
  setValues,
  existing,
  providers,
  onSwitchProvider,
  idPrefix = "conn",
}: {
  provider: ProviderEntry;
  values: Record<string, string>;
  setValues: (v: Record<string, string>) => void;
  existing?: ModelConnection;
  providers?: ProviderEntry[];
  onSwitchProvider?: (id: string) => void;
  idPrefix?: string;
}) {
  const hint = useKeyHint(provider, values.apiKey ?? "");
  return (
    <div className="grid gap-4">
      {provider.fields.map((f) => {
        const id = `${idPrefix}-${provider.id}-${f.key}`;
        const isKey = f.key === "apiKey";
        const savedSecret = existing && f.type === "secret" && existing.hasKey;
        return (
          <SettingField
            key={f.key}
            label={
              <>
                {f.label}
                {!f.required && <span className="font-normal text-muted-foreground"> (optional)</span>}
              </>
            }
            htmlFor={id}
            adornment={
              isKey && provider.keyUrl ? (
                <a href={provider.keyUrl} target="_blank" rel="noreferrer noopener" className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline">
                  Get a key <ExternalLink className="size-3" />
                </a>
              ) : undefined
            }
            hint={
              isKey && hint && !hint.matches ? (
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <Info className="size-3.5 shrink-0 text-warning" />
                  <span className="text-foreground">
                    {hint.likelyProvider
                      ? `This looks like ${article(providerLabel(providers, hint.likelyProvider))} ${providerLabel(providers, hint.likelyProvider)} key.`
                      : `This doesn't look like a ${provider.label} key. Check you copied all of it.`}
                  </span>
                  {hint.likelyProvider && onSwitchProvider && (
                    <button type="button" className="font-medium text-foreground underline underline-offset-4" onClick={() => onSwitchProvider(hint.likelyProvider!)}>
                      Switch to {providerLabel(providers, hint.likelyProvider)}
                    </button>
                  )}
                </span>
              ) : (
                f.help
              )
            }
          >
            <FieldInput f={f} id={id} value={values[f.key] ?? ""} onChange={(v) => setValues({ ...values, [f.key]: v })} lockedHint={savedSecret ? "Saved. Paste a new one to replace it." : undefined} />
          </SettingField>
        );
      })}
    </div>
  );
}

const initialValues = (p: ProviderEntry, keep: Record<string, string> = {}) =>
  Object.fromEntries(p.fields.map((f) => [f.key, keep[f.key] ?? (f.type === "select" || (f.type === "text" && f.options?.length) ? (f.options?.[0]?.value ?? "") : "")]));

/** Step 2: the provider's form. */
export function ConnectForm({
  provider,
  providers,
  onBack,
  onConnected,
  onSwitchProvider,
  carry,
}: {
  provider: ProviderEntry;
  providers: ProviderEntry[];
  onBack?: () => void;
  onConnected: (c: ModelConnection) => void;
  onSwitchProvider: (id: string, carry: Record<string, string>) => void;
  carry?: Record<string, string>;
}) {
  const qc = useQueryClient();
  const [values, setValues] = useState<Record<string, string>>(() => initialValues(provider, carry));
  const [label, setLabel] = useState("");
  const add = useMutation({
    mutationFn: () => modelsApi.addConnection({ provider: provider.id, label: label.trim() || undefined, fields: Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim())) }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ predicate: (q) => ["models", "setup", "connectors"].includes(String(q.queryKey[0])) });
      onConnected(c);
    },
  });
  const suggested = add.error instanceof ApiError && typeof add.error.data.suggestedProvider === "string" ? add.error.data.suggestedProvider : null;
  const missing = provider.fields.some((f) => f.required && !values[f.key]?.trim());
  const switchTo = (id: string) => onSwitchProvider(id, values);

  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!missing) add.mutate();
      }}
    >
      <div className="flex items-start gap-3">
        {onBack && (
          <Button type="button" size="icon" variant="ghost" onClick={onBack} aria-label="Back to providers" className="-ml-1">
            <ArrowLeft className="size-4" />
          </Button>
        )}
        <ProviderMark provider={provider.id} label={provider.label} size="lg" />
        <div className="min-w-0">
          <p className="text-[15px] font-semibold tracking-tight">{provider.label}</p>
          <p className="mt-0.5 text-[13px] text-muted-foreground">{provider.blurb}</p>
        </div>
      </div>

      <ConnectionFields provider={provider} values={values} setValues={setValues} providers={providers} onSwitchProvider={switchTo} />

      <SettingField label={<>Name <span className="font-normal text-muted-foreground">(optional)</span></>} htmlFor={`conn-label-${provider.id}`} hint="Tells two accounts with the same provider apart.">
        <Input id={`conn-label-${provider.id}`} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={`${provider.label.replace(/ \(.*\)$/, "")} (work)`} maxLength={60} />
      </SettingField>

      {add.error ? (
        <div className="space-y-2">
          <ErrorNote error={add.error} />
          {suggested && (
            <Button type="button" size="sm" onClick={() => switchTo(suggested)}>
              Switch to {providerLabel(providers, suggested)}
            </Button>
          )}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
          {provider.accountModels ? "Steward lists the models your account can use." : "Steward checks access the first time it uses a model."} Keys are stored encrypted on your server.
        </p>
        <Button type="submit" variant="primary" size="sm" loading={add.isPending} disabled={missing}>
          {add.isPending ? (provider.accountModels ? "Connecting and listing models…" : "Connecting…") : "Connect"}
        </Button>
      </div>
    </form>
  );
}

/** Both steps together: provider list → form. `onConnected` gets the new connection. */
export function AddConnection({
  providers,
  onConnected,
  variant = "list",
  initialProvider,
}: {
  providers: ProviderEntry[];
  onConnected: (c: ModelConnection) => void;
  variant?: "list" | "grid";
  initialProvider?: string;
}) {
  const [picked, setPicked] = useState<{ id: string; carry?: Record<string, string> } | null>(initialProvider ? { id: initialProvider } : null);
  const provider = picked ? providers.find((p) => p.id === picked.id) : undefined;
  if (!provider) return <ProviderList providers={providers} variant={variant} onPick={(p) => setPicked({ id: p.id })} />;
  // ChatGPT connects by signing in (Continue with ChatGPT), not with a key form.
  if (provider.signIn === "chatgpt") return <ChatGptConnect onBack={() => setPicked(null)} onConnected={onConnected} />;
  return (
    <ConnectForm
      key={provider.id}
      provider={provider}
      providers={providers}
      carry={picked?.carry}
      onBack={() => setPicked(null)}
      onConnected={onConnected}
      onSwitchProvider={(id, carry) => setPicked({ id, carry: carry.apiKey ? { apiKey: carry.apiKey } : undefined })}
    />
  );
}
