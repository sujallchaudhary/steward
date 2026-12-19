/**
 * Google sign-in pieces for the Google Calendar and YouTube connector sheets.
 *
 * Own OAuth client (Web application): a normal redirect. Built-in client (Desktop app, PKCE + loopback
 * redirect): when the dashboard is open on the server's own machine, Google sends the browser straight
 * back; otherwise Google ends on a page that doesn't load (http://127.0.0.1…) and the user pastes that
 * address here.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Calendar, ChevronDown, ExternalLink } from "lucide-react";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { ConfigForm, SettingsCard } from "./ConfigForm.tsx";
import { Button, ErrorNote, Input, cn } from "./ui.tsx";
import { type Connector, api } from "../lib/api.ts";

// A tiny shared store: the header button starts the sign-in, the sheet body shows the paste box.
let pasteUrl: string | null = null;
const listeners = new Set<() => void>();
const setPasteUrl = (url: string | null) => {
  pasteUrl = url;
  for (const l of listeners) l();
};
const usePasteUrl = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => pasteUrl,
  );

const isLoopback = () => ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);

/** "Sign in with Google" / "Reconnect" / "Enable time-blocking". `shared` = the built-in client signs in. */
export function GoogleSignInButton({ label, write = false, shared, variant = "primary" }: { label: string; write?: boolean; shared: boolean; variant?: "primary" | "secondary" }) {
  const start = useMutation({
    mutationFn: async () => {
      // Open the tab now, inside the click, so popup blockers allow it; it's pointed at Google below.
      const tab = shared && !isLoopback() ? window.open("about:blank", "_blank") : null;
      try {
        const r = await api.post<{ url: string; mode: "redirect" | "direct" | "paste" }>("/api/connectors/google/sign-in", { write });
        if (r.mode !== "paste") {
          tab?.close();
          window.location.assign(r.url);
          return;
        }
        if (tab) {
          tab.opener = null;
          tab.location.href = r.url;
        }
        setPasteUrl(r.url);
      } catch (err) {
        tab?.close();
        throw err;
      }
    },
  });
  return (
    <>
      <Button size="sm" variant={variant} onClick={() => start.mutate()} loading={start.isPending} title={write ? "Lets Steward add focus blocks, only after you approve each request" : undefined}>
        {!write && <Calendar className="size-3.5" />} {label}
      </Button>
      {start.error ? <p className="w-full text-xs text-danger">{start.error instanceof Error ? start.error.message : String(start.error)}</p> : null}
    </>
  );
}

/** After a sign-in in another tab: paste the address that tab ended on. */
export function GooglePasteBox() {
  const qc = useQueryClient();
  const url = usePasteUrl();
  const [value, setValue] = useState("");
  const finish = useMutation({
    mutationFn: () => api.post<{ ok: boolean; email: string | null }>("/api/connectors/google/finish", { url: value.trim() }),
    onSuccess: async () => {
      setPasteUrl(null);
      setValue("");
      await qc.invalidateQueries();
    },
  });
  if (!url) return null;
  return (
    <SettingsCard
      title="Paste the address from your browser"
      description="Google opened in a new tab. After you allow access, that tab ends on a page that doesn't load (its address starts with http://127.0.0.1). That's expected: copy the whole address and paste it here."
    >
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          finish.mutate();
        }}
      >
        <Input value={value} onChange={(e) => setValue(e.target.value)} placeholder="http://127.0.0.1:8080/connectors/google/callback?state=…&code=…" aria-label="Address from your browser" autoFocus />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" variant="primary" loading={finish.isPending} disabled={!value.trim()}>
            Finish sign-in
          </Button>
          <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
            Open Google sign-in again <ExternalLink className="size-3" />
          </a>
          <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={() => setPasteUrl(null)}>
            Cancel
          </Button>
        </div>
        {finish.error ? <ErrorNote error={finish.error} /> : null}
      </form>
    </SettingsCard>
  );
}

/**
 * Steward builds the redirect URI from the address the dashboard is open at, so this only warns when
 * an explicit address (PUBLIC_URL, or Settings → General → Public address) is set to another one:
 * Google would send the browser back there and reject the sign-in with redirect_uri_mismatch.
 */
function OriginMismatch({ publicUrl }: { publicUrl?: { url: string; source: "env" | "dashboard" } | null }) {
  if (!publicUrl) return null;
  let configured: string;
  try {
    configured = new URL(publicUrl.url).origin;
  } catch {
    return null;
  }
  const here = window.location.origin;
  if (configured === here) return null;
  const mono = (t: string) => <span className="font-mono text-xs">{t}</span>;
  return (
    <div className="rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-[13px] leading-relaxed text-foreground">
      You opened Steward at {mono(here)}, but its address is fixed to {mono(configured)}
      {publicUrl.source === "env" ? <> by {mono("PUBLIC_URL")} in the server's {mono(".env")}</> : <> in Settings → General</>}, so Google sends you back there.{" "}
      {publicUrl.source === "env" ? (
        <>
          Remove {mono("PUBLIC_URL")} (Steward then uses the address you open it at) or set it to {mono(here)}, and restart Steward.
        </>
      ) : (
        <>Clear the public address in Settings → General (Steward then uses the address you open it at) or set it to {mono(here)}.</>
      )}{" "}
      Then register the redirect URI below in your OAuth client.
    </div>
  );
}

/** The Google client form: shown as is without a built-in client, otherwise tucked under "Advanced". */
export function GoogleClientSettings({ c, redirectUri }: { c: Connector; redirectUri?: ReactNode }) {
  const builtIn = Boolean(c.meta?.sharedAvailable) && c.meta?.clientKind !== "own";
  const [open, setOpen] = useState(!builtIn);
  return (
    <div className="space-y-2">
      {builtIn && (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex w-full items-center justify-between gap-3 rounded-lg border px-4 py-3 text-left text-[13px] transition-colors hover:bg-muted/40"
          aria-expanded={open}
        >
          <span>
            <span className="font-medium text-foreground">Advanced: use your own Google Cloud client</span>
            <span className="mt-0.5 block text-xs text-muted-foreground">Not needed: Sign in with Google works without it.</span>
          </span>
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />
        </button>
      )}
      {open && (
        <>
          <ConfigForm
            section="google"
            title={builtIn ? "Your own OAuth client" : "Configuration"}
            description={
              c.meta?.clientKind === "own" && c.meta?.sharedAvailable
                ? "Steward signs in with this client. Clear both fields to use the built-in Sign in with Google (you'll sign in again)."
                : "A Web application OAuth client from your Google Cloud project. Stored encrypted on your server."
            }
          />
          <OriginMismatch publicUrl={c.meta?.publicUrl} />
          {redirectUri}
        </>
      )}
    </div>
  );
}

/** YouTube Learn Later: how it works, plus the playlist link (no sign-in needed). */
export function YoutubePlaylist({ c }: { c: Connector }) {
  return (
    <div className="space-y-4">
      <ol className="list-decimal space-y-1.5 rounded-lg border px-4 py-3 pl-8 text-[13px] text-muted-foreground">
        <li>
          <span className="text-foreground">Signed in with Google:</span> make a playlist named “Learn Later” on YouTube (it can stay private). Steward checks it every 30 minutes and
          adds new videos with their length.
        </li>
        <li>
          <span className="text-foreground">No sign-in:</span> set a playlist to Unlisted or Public and paste its link below. Steward reads its feed (the newest 15 videos); lengths are
          estimated until you sign in.
        </li>
      </ol>
      {c.meta?.googleSignIn && !c.meta.googleConnected && (
        <div className="flex flex-wrap items-center gap-2">
          <GoogleSignInButton label={c.meta.playlistId ? "Sign in with Google for exact lengths" : "Sign in with Google"} shared={c.meta.clientKind === "shared"} variant="secondary" />
        </div>
      )}
      <ConfigForm section="youtube" title="Playlist link" description="Used instead of the account playlist when set. Up to 20 new videos are added per check." />
    </div>
  );
}
