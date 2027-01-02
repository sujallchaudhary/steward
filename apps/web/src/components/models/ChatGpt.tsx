/**
 * "Continue with ChatGPT" (the owner's ChatGPT Plus/Pro plan instead of an API key), following
 * OpenAI's UI guidelines (https://developers.openai.com/siwc/ui-ux-guidelines):
 *   - `ChatGptButton`: the approved button, "Continue with ChatGPT" with the ChatGPT logo on black
 *     (white in dark mode; both are approved formats).
 *   - `ChatGptConnect`: start → sign in in a new tab → paste the address of the page that doesn't load
 *     (Steward usually runs on a server, so 127.0.0.1:1455 is the owner's own computer). When the
 *     dashboard is on the same machine, the server may finish it by itself; the view is polled.
 *   - `ChatGptWelcome`: the one-time "You're using your ChatGPT plan" modal.
 *   - `PlanUsageLine`: "Using ChatGPT plan · Manage usage" (or "Usage limit reached · Manage usage")
 *     near the composer while the selection runs on the plan.
 *   - `ChatGptPlanCard`: the connection's plan status, Sign in again / Enable plan usage / Sign out.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { type ModelConnection, modelsApi } from "@/lib/api.ts";
import { CHATGPT_USAGE_URL, PLAN_TEXT, callbackProblem, pendingWelcome, planState, signedInSince } from "@/lib/chatgpt.ts";
import { Button, ErrorNote, Textarea, cn } from "../ui.tsx";
import { useModelsView } from "./shared.tsx";

const invalidate = (qc: ReturnType<typeof useQueryClient>) => qc.invalidateQueries({ predicate: (q) => ["models", "setup", "connectors"].includes(String(q.queryKey[0])) });

/** The ChatGPT logo from OpenAI's sign-in button assets (developers.openai.com/assets/siwc/sign-in-buttons). */
export function ChatGptLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 21 21" aria-hidden className={cn("size-4 shrink-0", className)} fill="currentColor">
      <path d="M11.8102 19.1625C11.2327 19.1625 10.6841 19.0528 10.1643 18.8334C9.64459 18.6139 9.18259 18.3078 8.77834 17.9151C8.33944 18.0653 7.88322 18.1404 7.40967 18.1404C6.63582 18.1404 5.91972 17.9498 5.26137 17.5686C4.60302 17.1875 4.07172 16.6677 3.66747 16.0094C3.27477 15.351 3.07842 14.6176 3.07842 13.8091C3.07842 13.4742 3.12462 13.1103 3.21702 12.7176C2.75502 12.2903 2.39697 11.7994 2.14287 11.245C1.88877 10.679 1.76172 10.09 1.76172 9.47785C1.76172 8.85415 1.89454 8.25355 2.16019 7.67605C2.42584 7.09855 2.79544 6.6019 3.26899 6.1861C3.75409 5.75875 4.31427 5.46422 4.94952 5.30252C5.07657 4.64417 5.34222 4.05512 5.74647 3.53537C6.16227 3.00407 6.67047 2.58827 7.27107 2.28797C7.87167 1.98767 8.51269 1.83752 9.19414 1.83752C9.77164 1.83752 10.3203 1.94725 10.84 2.1667C11.3598 2.38615 11.8218 2.69222 12.226 3.08492C12.6649 2.93477 13.1211 2.8597 13.5947 2.8597C14.3685 2.8597 15.0846 3.05027 15.743 3.43142C16.4013 3.81257 16.9269 4.33232 17.3196 4.99067C17.7238 5.64902 17.9259 6.38245 17.9259 7.19095C17.9259 7.5259 17.8797 7.88973 17.7873 8.28242C18.2493 8.70977 18.6074 9.20643 18.8615 9.77238C19.1156 10.3268 19.2426 10.91 19.2426 11.5222C19.2426 12.1459 19.1098 12.7465 18.8442 13.324C18.5785 13.9015 18.2031 14.4039 17.718 14.8313C17.2445 15.2471 16.6901 15.5358 16.0548 15.6975C15.9278 16.3559 15.6564 16.9449 15.2406 17.4647C14.8363 17.996 14.3339 18.4118 13.7333 18.7121C13.1327 19.0124 12.4917 19.1625 11.8102 19.1625ZM7.53094 16.9969C8.10844 16.9969 8.61087 16.8756 9.03822 16.6331L12.2953 14.762C12.4108 14.6811 12.4686 14.5714 12.4686 14.4328V12.9429L8.27592 15.351C8.02182 15.5012 7.76772 15.5012 7.51362 15.351L4.23919 13.4626C4.23919 13.4973 4.23342 13.5377 4.22187 13.5839C4.22187 13.6301 4.22187 13.6994 4.22187 13.7918C4.22187 14.3808 4.36047 14.9237 4.63767 15.4203C4.92642 15.9054 5.32489 16.2866 5.83309 16.5638C6.34129 16.8525 6.90724 16.9969 7.53094 16.9969ZM7.70419 14.1729C7.77349 14.2076 7.83702 14.2249 7.89477 14.2249C7.95252 14.2249 8.01027 14.2076 8.06802 14.1729L9.36739 13.4279L5.19207 11.0024C4.93797 10.8523 4.81092 10.6271 4.81092 10.3268V6.56725C4.23342 6.82135 3.77142 7.21405 3.42492 7.74535C3.07842 8.2651 2.90517 8.8426 2.90517 9.47785C2.90517 10.0438 3.04954 10.5866 3.33829 11.1064C3.62704 11.6261 4.00242 12.0189 4.46442 12.2845L7.70419 14.1729ZM11.8102 18.0191C12.4224 18.0191 12.9768 17.8805 13.4734 17.6033C13.9701 17.3261 14.3628 16.9449 14.6515 16.4598C14.9403 15.9747 15.0846 15.4319 15.0846 14.8313V11.0891C15.0846 10.9505 15.0269 10.8465 14.9114 10.7772L13.5947 10.0149V14.8486C13.5947 15.1489 13.4676 15.3741 13.2135 15.5243L9.93912 17.4127C10.5051 17.817 11.1288 18.0191 11.8102 18.0191ZM12.4686 11.6781V9.32192L10.5108 8.21312L8.53579 9.32192V11.6781L10.5108 12.7869L12.4686 11.6781ZM7.40967 6.15145C7.40967 5.85115 7.53672 5.62592 7.79082 5.47577L11.0652 3.58735C10.4993 3.1831 9.87559 2.98097 9.19414 2.98097C8.58199 2.98097 8.02759 3.11957 7.53094 3.39677C7.03429 3.67397 6.64159 4.05512 6.35284 4.54022C6.07564 5.02532 5.93704 5.56817 5.93704 6.16878V9.89365C5.93704 10.0323 5.99479 10.142 6.11029 10.2228L7.40967 10.9851V6.15145ZM16.2108 14.4328C16.7883 14.1787 17.2445 13.786 17.5794 13.2547C17.9259 12.7234 18.0992 12.1459 18.0992 11.5222C18.0992 10.9562 17.9548 10.4134 17.6661 9.89365C17.3773 9.3739 17.0019 8.9812 16.5399 8.71555L13.3002 6.84445C13.2309 6.79825 13.1673 6.78092 13.1096 6.79248C13.0518 6.79248 12.9941 6.8098 12.9363 6.84445L11.637 7.5721L15.8296 10.0149C15.9567 10.0842 16.0491 10.1766 16.1068 10.2921C16.1761 10.3961 16.2108 10.5231 16.2108 10.6733V14.4328ZM12.7284 5.6317C12.9825 5.47 13.2366 5.47 13.4907 5.6317L16.7825 7.55477C16.7825 7.47393 16.7825 7.36997 16.7825 7.24292C16.7825 6.68852 16.6439 6.163 16.3667 5.66635C16.101 5.15815 15.7141 4.7539 15.2059 4.4536C14.7093 4.1533 14.1318 4.00315 13.4734 4.00315C12.8959 4.00315 12.3935 4.12442 11.9661 4.36697L8.70904 6.23808C8.59354 6.31892 8.53579 6.42865 8.53579 6.56725V8.0572L12.7284 5.6317Z" />
    </svg>
  );
}

/** The approved sign-in button: black with the ChatGPT logo (white on black in dark mode). */
export function ChatGptButton({ children = "Continue with ChatGPT", loading, className, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { loading?: boolean }) {
  return (
    <button
      type="button"
      data-oai-siwc-button
      {...rest}
      disabled={loading || rest.disabled}
      className={cn(
        "inline-flex h-10 items-center justify-center gap-2 rounded-full bg-foreground px-5 text-sm font-medium text-background shadow-xs transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-60",
        className,
      )}
    >
      <ChatGptLogo className="size-[18px]" />
      {loading ? "Opening ChatGPT…" : children}
    </button>
  );
}

export function ManageUsageLink({ className, children = "Manage usage" }: { className?: string; children?: React.ReactNode }) {
  return (
    <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer noopener" className={cn("inline-flex items-center gap-1 font-medium text-brand hover:underline", className)}>
      {children} <ExternalLink className="size-3" />
    </a>
  );
}

/**
 * Sign in: the button opens ChatGPT in a new tab, then the paste box. `consent` asks again for plan
 * usage after a decline; `newAccount` registers a different ChatGPT account.
 */
export function ChatGptConnect({ onBack, onConnected, consent, newAccount, compact }: { onBack?: () => void; onConnected: (c: ModelConnection) => void; consent?: boolean; newAccount?: boolean; compact?: boolean }) {
  const qc = useQueryClient();
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [pasted, setPasted] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  const done = useRef(false);
  const tab = useRef<Window | null>(null);
  const start = useMutation({
    mutationFn: () => modelsApi.chatgptStart({ ...(consent && { consent: true }), ...(newAccount && { newAccount: true }) }),
    onSuccess: ({ url }) => {
      setStartedAt(Date.now() - 5_000);
      if (tab.current && !tab.current.closed) tab.current.location.href = url;
      else window.open(url, "_blank", "noopener");
    },
    onError: () => tab.current?.close(),
  });
  // Open the tab inside the click (popup blockers), then point it at ChatGPT once the URL is ready.
  const begin = () => {
    const w = window.open("about:blank", "_blank");
    if (w) w.opener = null;
    tab.current = w;
    start.mutate();
  };
  const finish = useMutation({
    mutationFn: (url: string) => modelsApi.chatgptFinish(url),
    onSuccess: (c) => {
      done.current = true;
      void invalidate(qc);
      onConnected(c);
    },
  });
  // Same machine: the server may finish the sign-in by itself (it listens on 127.0.0.1:1455).
  const view = useQuery({ queryKey: ["models"], queryFn: modelsApi.view, enabled: startedAt !== null, refetchInterval: startedAt !== null ? 3_000 : false });
  useEffect(() => {
    if (startedAt === null || done.current) return;
    const c = signedInSince(view.data, startedAt);
    if (c) {
      done.current = true;
      void invalidate(qc);
      onConnected(c);
    }
  }, [view.data, startedAt, onConnected, qc]);

  const submit = () => {
    const problem = callbackProblem(pasted);
    setShown(problem);
    if (!problem) finish.mutate(pasted.trim());
  };

  return (
    <div className="space-y-5">
      {!compact && (
        <div className="flex items-start gap-3">
          {onBack && (
            <Button type="button" size="icon" variant="ghost" onClick={onBack} aria-label="Back to providers" className="-ml-1">
              <ArrowLeft className="size-4" />
            </Button>
          )}
          <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-md bg-foreground text-background">
            <ChatGptLogo className="size-5" />
          </span>
          <div className="min-w-0">
            <p className="text-[15px] font-semibold tracking-tight">Use your ChatGPT plan</p>
            <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
              Steward's AI requests use your ChatGPT Plus or Pro plan instead of an API key, and count toward its limits. No API bill; you can set a limit for Steward in ChatGPT settings.
            </p>
          </div>
        </div>
      )}

      <div className="space-y-2">
        <ChatGptButton loading={start.isPending} onClick={begin}>
          {consent ? "Enable ChatGPT plan usage" : newAccount ? "Use a different ChatGPT account" : "Continue with ChatGPT"}
        </ChatGptButton>
        <ErrorNote error={start.error} />
        {start.data && (
          <p className="text-xs text-muted-foreground">
            No new tab?{" "}
            <a href={start.data.url} target="_blank" rel="noreferrer noopener" className="font-medium text-brand hover:underline">
              Open the ChatGPT sign-in page
            </a>
            .
          </p>
        )}
      </div>

      {startedAt !== null && (
        <form
          className="space-y-3 rounded-lg border bg-muted/30 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <label htmlFor="chatgpt-callback" className="block text-[13px] font-medium text-foreground">
            Paste the address you landed on
          </label>
          <p className="text-xs leading-relaxed text-muted-foreground">
            After signing in, your browser opens a page that doesn't load (127.0.0.1:1455…). Copy that page's full address and paste it here. It works for 15 minutes.
          </p>
          <Textarea
            id="chatgpt-callback"
            value={pasted}
            onChange={(e) => {
              setPasted(e.target.value);
              setShown(null);
            }}
            rows={3}
            spellCheck={false}
            placeholder="http://127.0.0.1:1455/auth/callback?code=…&state=…"
            className="font-mono text-[12px]"
          />
          {shown && <p className="text-xs text-danger">{shown}</p>}
          <ErrorNote error={finish.error} />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">Running Steward on this computer? It may finish by itself.</p>
            <Button type="submit" size="sm" variant="primary" loading={finish.isPending} disabled={!pasted.trim()}>
              Finish sign-in
            </Button>
          </div>
        </form>
      )}

      {!compact && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          Requests go to OpenAI under your plan. Steward stores the sign-in encrypted on your server and never uses another billing path when the plan's limit is reached.
        </p>
      )}
    </div>
  );
}

/** The one-time welcome after the first sign-in with plan usage (`suspend` while another dialog is open). */
export function ChatGptWelcome({ suspend }: { suspend?: boolean }) {
  const qc = useQueryClient();
  const { data } = useModelsView();
  const pending = pendingWelcome(data);
  const seen = useMutation({ mutationFn: () => modelsApi.chatgptWelcomeSeen(), onSettled: () => invalidate(qc) });
  const [closed, setClosed] = useState(false);
  const open = Boolean(pending) && !closed && !suspend;
  const dismiss = () => {
    setClosed(true);
    seen.mutate();
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && dismiss()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader className="items-center text-center sm:text-center">
          <span aria-hidden className="mb-2 grid size-12 place-items-center rounded-full bg-foreground text-background">
            <ChatGptLogo className="size-6" />
          </span>
          <DialogTitle>You're using your ChatGPT plan</DialogTitle>
          <DialogDescription className="leading-relaxed">
            Steward's AI requests now use your ChatGPT plan{pending?.plan?.email ? ` (${pending.plan.email})` : ""} instead of an API key, and count toward its usage limits. You can review usage and set a limit for Steward in{" "}
            <ManageUsageLink>ChatGPT settings</ManageUsageLink>.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="sm:justify-center">
          <Button variant="primary" onClick={dismiss}>
            Got it
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** "Using ChatGPT plan · Manage usage" near the composer while the selection runs on the plan. */
export function PlanUsageLine({ className }: { className?: string }) {
  const { data } = useModelsView();
  const state = planState(data);
  if (!state) return null;
  const warn = state !== "using";
  return (
    <div
      role={warn ? "status" : undefined}
      className={cn("mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-3 py-1.5 text-xs", warn ? "border border-warning/30 bg-warning/5 text-foreground" : "bg-muted/50 text-muted-foreground", className)}
    >
      <ChatGptLogo className="size-3.5 text-foreground" />
      <span className={cn(warn && "font-medium")}>{PLAN_TEXT[state]}</span>
      <span aria-hidden>·</span>
      {state === "signed_out" || state === "disabled" ? (
        <a href="/models" className="font-medium text-brand hover:underline">
          {state === "signed_out" ? "Sign in again" : "Enable it"}
        </a>
      ) : (
        <ManageUsageLink />
      )}
      {state === "limited" && <span className="text-muted-foreground">Steward paused background work on your plan until a request goes through again.</span>}
    </div>
  );
}

/** The plan section of a ChatGPT connection (in Manage connection). */
export function ChatGptPlanCard({ connection: c }: { connection: ModelConnection }) {
  const qc = useQueryClient();
  const [flow, setFlow] = useState<null | "signin" | "consent" | "newAccount">(null);
  const signOut = useMutation({ mutationFn: () => modelsApi.chatgptSignOut(c.id), onSettled: () => invalidate(qc) });
  const p = c.plan;
  return (
    <section className="space-y-4 rounded-lg border px-5 py-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium">ChatGPT plan</p>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {p?.signedIn ? <>Signed in{p.email ? <> as <span className="text-foreground">{p.email}</span></> : null}. </> : "Signed out. "}
            {p?.signedIn && !p.planUsage
              ? "Plan usage wasn't allowed at sign-in, so Steward can't run models on it."
              : c.status === "usage_limit"
                ? "Usage limit reached: requests on your plan are paused until one goes through again."
                : "Requests count toward your plan's limits, not an API bill."}
          </p>
        </div>
        <ManageUsageLink className="shrink-0 text-xs" />
      </div>
      {flow ? (
        <ChatGptConnect compact consent={flow === "consent"} newAccount={flow === "newAccount"} onConnected={() => setFlow(null)} />
      ) : (
        <div className="flex flex-wrap gap-2">
          {!p?.signedIn && <ChatGptButton onClick={() => setFlow("signin")} />}
          {p?.signedIn && !p.planUsage && <ChatGptButton onClick={() => setFlow("consent")}>Enable ChatGPT plan usage</ChatGptButton>}
          {p?.signedIn && (
            <Button size="sm" onClick={() => signOut.mutate()} loading={signOut.isPending}>
              Sign out
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setFlow("newAccount")}>
            Use a different ChatGPT account
          </Button>
        </div>
      )}
      {signOut.data && !signOut.data.revoked && <p className="text-xs text-warning">Signed out here, but ChatGPT didn't confirm it. You can disconnect Steward in ChatGPT Settings.</p>}
      <ErrorNote error={signOut.error} />
    </section>
  );
}

/** The Usage page's callout when a ChatGPT plan is connected: plan usage vs API spending, and Manage usage. */
export function PlanUsageNote({ className }: { className?: string }) {
  const { data } = useModelsView();
  const c = data?.connections.find((x) => x.provider === "chatgpt" && x.plan?.signedIn);
  if (!c) return null;
  return (
    <div className={cn("mb-6 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-card px-4 py-3 text-[13px] shadow-xs", className)}>
      <ChatGptLogo className="size-4 text-foreground" />
      <p className="min-w-0 flex-1 text-muted-foreground">
        <span className="font-medium text-foreground">ChatGPT plan usage</span> shows here with its tokens at $0: it counts toward your ChatGPT plan's limits, not an API bill or Steward's spending cap.
        {c.status === "usage_limit" && <span className="text-foreground"> Usage limit reached: requests on your plan are paused.</span>} View and manage your ChatGPT usage there.
      </p>
      <ManageUsageLink className="shrink-0" />
    </div>
  );
}
