/**
 * Get started: the first-run setup after installing. Five short steps (you, AI model, a chat app,
 * optional extras, done), each reusing the forms from Connectors and Settings. Progress comes from
 * GET /api/setup, which is computed from the profile and the connector list on the server.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Calendar, Check, CheckCircle2, ExternalLink, Globe, Mic } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AddConnection } from "../components/models/AddConnection.tsx";
import { ChatGptWelcome } from "../components/models/ChatGpt.tsx";
import { CurrentModel } from "../components/models/CurrentModel.tsx";
import { ChangeModelDialog } from "../components/models/ModelDialogs.tsx";
import { SelectionPane } from "../components/models/SelectModel.tsx";
import { providerOf, useCatalog, useModelsView } from "../components/models/shared.tsx";
import { ConfigForm, SaveHint, SettingField, SettingsCard } from "../components/ConfigForm.tsx";
import { Badge, Button, ErrorNote, Input, PageHeader, Spinner, StatusDot, cn } from "../components/ui.tsx";
import { type Connector, type ModelConnection, type SetupStatus, api } from "../lib/api.ts";
import { Link, navigate } from "../lib/router.tsx";
import { TelegramLink, WhatsAppLink } from "./Connectors.tsx";

type StepId = "profile" | "ai" | "chat" | "extras" | "done";
const STEPS: Array<{ id: StepId; label: string; hint: string }> = [
  { id: "profile", label: "About you", hint: "Name and time zone" },
  { id: "ai", label: "AI model", hint: "The model Steward thinks with" },
  { id: "chat", label: "Chat app", hint: "Telegram or WhatsApp" },
  { id: "extras", label: "Extras", hint: "Optional" },
  { id: "done", label: "Done", hint: "Start using Steward" },
];

/** The browser's zone, with legacy aliases mapped to the names the server stores (Asia/Calcutta → Asia/Kolkata). */
const ZONE_ALIASES: Record<string, string> = { "Asia/Calcutta": "Asia/Kolkata", "Asia/Katmandu": "Asia/Kathmandu", "Asia/Saigon": "Asia/Ho_Chi_Minh", "Europe/Kiev": "Europe/Kyiv", "America/Buenos_Aires": "America/Argentina/Buenos_Aires" };
const browserZone = () => {
  const z = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return ZONE_ALIASES[z] ?? z;
};

function useSetup() {
  return useQuery({ queryKey: ["setup"], queryFn: () => api.get<SetupStatus>("/api/setup") });
}
function useConnectors(poll = false) {
  return useQuery({ queryKey: ["connectors"], queryFn: () => api.get<Connector[]>("/api/connectors"), refetchInterval: poll ? 5000 : false });
}

function StepNav({ step, setStep, status }: { step: StepId; setStep: (s: StepId) => void; status: SetupStatus }) {
  const done = (id: StepId) => status.steps.find((s) => s.id === id)?.done ?? false;
  return (
    <nav aria-label="Setup steps">
      <ol className="flex gap-1 overflow-x-auto md:flex-col">
        {STEPS.map((s, i) => {
          const isDone = done(s.id);
          const active = s.id === step;
          return (
            <li key={s.id} className="shrink-0">
              <button
                type="button"
                onClick={() => setStep(s.id)}
                aria-current={active ? "step" : undefined}
                className={cn(
                  "flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
                  active && "bg-muted",
                )}
              >
                <span
                  className={cn(
                    "grid size-6 shrink-0 place-items-center rounded-full border text-xs font-medium tabular",
                    isDone ? "border-transparent bg-success/15 text-success" : active ? "border-foreground/30 text-foreground" : "text-muted-foreground",
                  )}
                >
                  {isDone ? <Check className="size-3.5" /> : i + 1}
                </span>
                <span className="min-w-0">
                  <span className={cn("block text-sm", active ? "font-medium text-foreground" : "text-foreground/80")}>{s.label}</span>
                  <span className="hidden text-xs text-muted-foreground md:block">{isDone ? "Done" : s.hint}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** Back / Skip / Continue under each step. */
function StepFooter({ onBack, onNext, nextLabel = "Continue", done, children }: { onBack?: () => void; onNext: () => void; nextLabel?: string; done: boolean; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
      <div>
        {onBack && (
          <Button variant="ghost" size="sm" onClick={onBack}>
            Back
          </Button>
        )}
      </div>
      <div className="flex items-center gap-2">
        {children}
        <Button variant={done ? "primary" : "secondary"} size="sm" onClick={onNext}>
          {done ? nextLabel : "Skip for now"}
          {done && <ArrowRight className="size-3.5" />}
        </Button>
      </div>
    </div>
  );
}

function ProfileStep({ status, onNext }: { status: SetupStatus; onNext: () => void }) {
  const qc = useQueryClient();
  const browser = browserZone();
  const [name, setName] = useState(status.displayName ?? "");
  // A fresh install starts on UTC: suggest the browser's zone instead.
  const [tz, setTz] = useState(status.timezone === "UTC" && browser ? browser : status.timezone);
  const save = useMutation({
    mutationFn: () => api.patch("/api/settings", { timezone: tz.trim(), settings: { displayName: name.trim() } }),
    onSuccess: async () => {
      await qc.invalidateQueries();
      onNext();
    },
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <SettingsCard
        title="About you"
        description="What Steward calls you, and the time zone your day is planned in."
        footer={
          <>
            <SaveHint saved={false} savedText="">
              Change these any time in Settings.
            </SaveHint>
            <Button type="submit" variant="primary" size="sm" loading={save.isPending} disabled={!name.trim() || !tz.trim()}>
              Save and continue
            </Button>
          </>
        }
      >
        <div className="grid gap-5 sm:grid-cols-2">
          <SettingField label="Your name" htmlFor="setup-name">
            <Input id="setup-name" value={name} maxLength={60} autoComplete="name" autoFocus onChange={(e) => setName(e.target.value)} placeholder="e.g. Ada" />
          </SettingField>
          <SettingField
            label="Time zone"
            htmlFor="setup-tz"
            hint={
              browser && tz !== browser ? (
                <>
                  Your browser says {browser}.{" "}
                  <button type="button" className="font-medium text-foreground underline underline-offset-4" onClick={() => setTz(browser)}>
                    Use it
                  </button>
                </>
              ) : (
                "Taken from your browser. Rituals and the timetable use it."
              )
            }
          >
            <Input id="setup-tz" value={tz} onChange={(e) => setTz(e.target.value)} list="setup-tz-list" autoComplete="off" spellCheck={false} />
            <datalist id="setup-tz-list">
              {Intl.supportedValuesOf("timeZone").map((z) => (
                <option key={z} value={z} />
              ))}
            </datalist>
          </SettingField>
        </div>
        <div className="mt-4">
          <ErrorNote error={save.error} />
        </div>
      </SettingsCard>
    </form>
  );
}

/**
 * AI model: the same flow as Models → Add connection, inline. Provider → key → the recommended model
 * preselected → check. With a connection already, it shows the current model instead.
 */
function AiStep({ onNext }: { onNext: () => void }) {
  const view = useModelsView();
  const catalog = useCatalog();
  const [added, setAdded] = useState<ModelConnection | null>(null);
  const [adding, setAdding] = useState(false);
  const [change, setChange] = useState(false);
  if (view.isLoading || catalog.isLoading) return <Spinner />;
  if (view.error || catalog.error || !view.data || !catalog.data) return <ErrorNote error={view.error ?? catalog.error ?? "Couldn't load the model catalog."} />;
  const v = view.data;
  const providers = catalog.data;

  if (added) {
    const connection = v.connections.find((c) => c.id === added.id) ?? added;
    return (
      <>
      <ChatGptWelcome />
      <SettingsCard title="Choose a model" description="Steward picked the provider's recommended model. Change it if you like; choosing sends one tiny request to check it works.">
        <div className="space-y-4">
          <p className="flex items-center gap-2 rounded-lg border border-success/25 bg-success/5 px-4 py-2.5 text-[13px]">
            <CheckCircle2 className="size-4 shrink-0 text-success" />
            <span>
              Connected to {connection.label}. Found <span className="tabular font-medium">{connection.models.length}</span> models.
            </span>
          </p>
          <SelectionPane
            connection={connection}
            provider={providerOf(providers, connection)}
            connections={v.connections.some((c) => c.id === connection.id) ? v.connections : [...v.connections, connection]}
            providers={providers}
            onBack={() => setAdded(null)}
            onDone={onNext}
            doneLabel="Continue"
          />
        </div>
      </SettingsCard>
      </>
    );
  }

  if (adding || v.connections.length === 0)
    return (
      <SettingsCard
        title="Connect a model service"
        description="Pick a provider and paste its key, or use your ChatGPT plan with Continue with ChatGPT. Every provider's models and prices are already loaded, and Steward suggests a good one to start. Claude gives the best results."
        action={
          v.connections.length > 0 ? (
            <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          ) : undefined
        }
      >
        <AddConnection providers={providers} variant="grid" onConnected={setAdded} />
      </SettingsCard>
    );

  return (
    <div className="space-y-4">
      <CurrentModel view={v} providers={providers} onChange={() => setChange(true)} onAdd={() => setAdding(true)} />
      <p className="text-xs text-muted-foreground">
        Want another provider too?{" "}
        <button type="button" className="font-medium text-foreground underline underline-offset-4" onClick={() => setAdding(true)}>
          Add a connection
        </button>
        . More options live under{" "}
        <Link href="/models" className="font-medium text-foreground underline underline-offset-4">
          Models
        </Link>
        .
      </p>
      <ChangeModelDialog
        open={change}
        onOpenChange={setChange}
        view={v}
        providers={providers}
        onAddConnection={() => {
          setChange(false);
          setAdding(true);
        }}
      />
    </div>
  );
}

function ChatStep() {
  const { data: connectors, isLoading } = useConnectors(true);
  const telegram = connectors?.find((c) => c.id === "telegram");
  const whatsapp = connectors?.find((c) => c.id === "whatsapp");
  const [tab, setTab] = useState<string>(whatsapp?.status === "connected" && telegram?.status !== "connected" ? "whatsapp" : "telegram");
  if (isLoading) return <Spinner />;
  return (
    <Tabs value={tab} onValueChange={setTab} className="gap-4">
      <TabsList>
        <TabsTrigger value="telegram" className="px-3">
          Telegram {telegram?.status === "connected" && <Check className="size-3.5 text-success" />}
        </TabsTrigger>
        <TabsTrigger value="whatsapp" className="px-3">
          WhatsApp {whatsapp?.status === "connected" && <Check className="size-3.5 text-success" />}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="telegram" className="space-y-4">
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          Recommended. In Telegram, message <span className="font-medium text-foreground">@BotFather</span>, send <code className="rounded border bg-muted px-1 py-px font-mono text-[11.5px] text-foreground">/newbot</code>, and paste
          the token below. Then link your chat so the bot answers only you.
        </p>
        <ConfigForm section="telegram" title="Bot token" description="Checked with Telegram when you save." />
        {telegram && <TelegramLink c={telegram} />}
      </TabsContent>
      <TabsContent value="whatsapp" className="space-y-4">
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          Steward runs as a linked device on a <span className="font-medium text-foreground">spare</span> WhatsApp number, like WhatsApp Web. It's unofficial, so never link your main number.
        </p>
        <ConfigForm section="whatsapp" title="WhatsApp" description="Turn it on and enter your own number: the only one Steward answers." />
        {whatsapp?.meta?.whatsapp && <WhatsAppLink initial={whatsapp.meta.whatsapp} />}
      </TabsContent>
      <p className="text-xs text-muted-foreground">
        You can also skip this and talk to Steward only in the dashboard's{" "}
        <Link href="/chat" className="font-medium text-foreground underline underline-offset-4">
          Chat
        </Link>
        .
      </p>
    </Tabs>
  );
}

const EXTRAS: Array<{ id: SetupStatus["extras"][number]["id"]; title: string; detail: string; icon: typeof Calendar }> = [
  { id: "google", title: "Google Calendar", detail: "Plans your day around your meetings. Read-only unless you allow time-blocking.", icon: Calendar },
  { id: "voice", title: "Voice notes", detail: "Send voice notes on Telegram or WhatsApp; transcribed by OpenAI, Groq or your own server.", icon: Mic },
  { id: "exa", title: "Web search", detail: "Lets chat look things up and finds learning recommendations, with any AI model (Exa, or Firecrawl). Firecrawl also reads links you share.", icon: Globe },
];

function ExtrasStep({ status }: { status: SetupStatus }) {
  return (
    <SettingsCard title="Extras" description="All optional. Add them now or whenever you like under Connectors." bodyClassName="p-0">
      <ul className="divide-y border-t">
        {EXTRAS.map((x) => {
          const done = status.extras.find((e) => e.id === x.id)?.done ?? false;
          return (
            <li key={x.id} className="flex items-center gap-4 px-5 py-3.5">
              <span className="grid size-9 shrink-0 place-items-center rounded-md border bg-background text-foreground/80 shadow-xs">
                <x.icon className="size-[18px]" strokeWidth={1.75} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">{x.title}</p>
                <p className="mt-0.5 text-[13px] text-muted-foreground">{x.detail}</p>
              </div>
              {done ? (
                <StatusDot tone="good">Connected</StatusDot>
              ) : (
                <Button size="sm" onClick={() => navigate(`/connectors?open=${x.id}`)}>
                  Set up <ExternalLink className="size-3.5" />
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </SettingsCard>
  );
}

function DoneStep({ status, setStep }: { status: SetupStatus; setStep: (s: StepId) => void }) {
  const qc = useQueryClient();
  const finish = useMutation({
    mutationFn: (_to: string) => api.post<SetupStatus>("/api/setup/finish"),
    onSuccess: async (s, to: string) => {
      qc.setQueryData(["setup"], s);
      await qc.invalidateQueries();
      navigate(to);
    },
  });
  const missing = status.steps.filter((s) => !s.done);
  return (
    <SettingsCard
      title={missing.length ? "Almost there" : "You're all set"}
      description={
        missing.length
          ? "Steward works best with every step done, but you can finish the rest later."
          : "Say hi in Chat (or to your bot) and Steward will ask a few questions to get to know you. Your first morning brief comes tomorrow."
      }
      footer={
        <>
          <span className="min-w-0 flex-1">Get started stays under ⌘K if you want to come back.</span>
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => finish.mutate("/chat")} disabled={finish.isPending}>
              Say hi in Chat
            </Button>
            <Button variant="primary" size="sm" onClick={() => finish.mutate("/")} loading={finish.isPending}>
              Go to Today <ArrowRight className="size-3.5" />
            </Button>
          </div>
        </>
      }
    >
      <ul className="space-y-2">
        {status.steps.map((s) => {
          const meta = STEPS.find((x) => x.id === s.id)!;
          return (
            <li key={s.id} className="flex items-center justify-between gap-3 text-sm">
              <span className="flex items-center gap-2">
                {s.done ? <Check className="size-4 text-success" /> : <span className="size-4 rounded-full border border-dashed" aria-hidden />}
                {meta.label}
              </span>
              {s.done ? (
                <span className="text-xs text-muted-foreground">Done</span>
              ) : (
                <button type="button" className="text-xs font-medium text-foreground underline underline-offset-4" onClick={() => setStep(s.id)}>
                  Finish this step
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <div className="mt-3">
        <ErrorNote error={finish.error} />
      </div>
    </SettingsCard>
  );
}

export function Setup() {
  const { data: status, error, isLoading } = useSetup();
  const [step, setStep] = useState<StepId | null>(null);
  // Start at the first unfinished step (once).
  useEffect(() => {
    if (!status || step) return;
    setStep(status.steps.find((s) => !s.done)?.id ?? "extras");
  }, [status, step]);

  if (isLoading || (!step && !error)) return <Spinner />;
  if (error || !status || !step) return <ErrorNote error={error ?? "Couldn't load setup."} />;

  const index = STEPS.findIndex((s) => s.id === step);
  const go = (delta: number) => setStep(STEPS[Math.min(STEPS.length - 1, Math.max(0, index + delta))]!.id);
  const done = (id: StepId) => status.steps.find((s) => s.id === id)?.done ?? false;
  const requiredDone = status.steps.filter((s) => s.done).length;

  return (
    <>
      <PageHeader
        eyebrow="Get started"
        title="Set up Steward"
        subtitle="A few short steps and you're ready. Everything is saved on your own server and can be changed later."
        actions={
          <Badge tone={status.complete ? "good" : "neutral"} className="tabular">
            {requiredDone} of {status.steps.length} required steps done
          </Badge>
        }
      />
      <div className="grid grid-cols-1 gap-6 md:grid-cols-[220px_minmax(0,1fr)] md:gap-10">
        <StepNav step={step} setStep={setStep} status={status} />
        <div className="min-w-0 max-w-3xl space-y-4">
          {step === "profile" && <ProfileStep key={status.displayName ?? ""} status={status} onNext={() => go(1)} />}
          {step === "ai" && <AiStep onNext={() => go(1)} />}
          {step === "chat" && <ChatStep />}
          {step === "extras" && <ExtrasStep status={status} />}
          {step === "done" && <DoneStep status={status} setStep={setStep} />}
          {step !== "done" && (
            <StepFooter onBack={index > 0 ? () => go(-1) : undefined} onNext={() => go(1)} done={step === "extras" || done(step)} nextLabel={step === "extras" ? "Finish" : "Continue"} />
          )}
        </div>
      </div>
    </>
  );
}
