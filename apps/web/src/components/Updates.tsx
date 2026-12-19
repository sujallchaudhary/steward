import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpCircle, Check, Copy, ExternalLink, RefreshCw } from "lucide-react";
import { type ReactNode, useState } from "react";
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import { type AutoUpdateStatus, type UpdatesView, api } from "../lib/api.ts";
import { relative } from "../lib/format.ts";
import { navigate } from "../lib/router.tsx";
import { ConfigForm, SettingsCard } from "./ConfigForm.tsx";
import { Badge, Button, ErrorNote, Spinner, StatusDot, type Tone } from "./ui.tsx";

export function useUpdates() {
  return useQuery({ queryKey: ["updates"], queryFn: () => api.get<UpdatesView>("/api/updates"), staleTime: 10 * 60_000, refetchInterval: 60 * 60_000 });
}

const CHECK_ERRORS: Record<NonNullable<UpdatesView["error"]>, string> = {
  offline: "Couldn't reach GitHub at the last check.",
  "rate-limited": "GitHub asked to slow down; Steward will try again later.",
  "no-releases": "No releases published yet.",
  "bad-response": "GitHub's answer didn't look like a release.",
};

const RESULTS: Record<NonNullable<AutoUpdateStatus["lastResult"]>, { label: string; tone: Tone }> = {
  updated: { label: "Updated", tone: "good" },
  "up-to-date": { label: "Up to date", tone: "neutral" },
  skipped: { label: "Skipped", tone: "info" },
  failed: { label: "Failed", tone: "bad" },
  "rolled-back": { label: "Rolled back", tone: "warn" },
  "rollback-failed": { label: "Rollback failed", tone: "bad" },
  "check-failed": { label: "Couldn't check", tone: "warn" },
};

const POLICY: Record<AutoUpdateStatus["policy"], string> = {
  patch: "patch releases only (x.y.Z)",
  minor: "minor and patch releases; a new major version waits for you",
  all: "every release, including new major versions",
};

const SCHEDULER: Record<string, string> = {
  "systemd-system": "systemd timer",
  "systemd-user": "systemd user timer",
  launchd: "launchd",
  cron: "cron",
  none: "not scheduled",
};

/** A copyable shell command. */
function Command({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative rounded-md border bg-muted/50">
      <pre className="overflow-x-auto px-3 py-2 pr-11 font-mono text-[12px] leading-relaxed break-all whitespace-pre-wrap text-foreground">{value}</pre>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="absolute top-1 right-1 size-7 text-muted-foreground"
        aria-label={copied ? "Copied" : "Copy command"}
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
      </Button>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-sm font-medium">{children}</div>
    </div>
  );
}

function AutoUpdate({ u }: { u: UpdatesView }) {
  if (u.how !== "installer") {
    return <p className="text-[13px] text-muted-foreground">Automatic updates come with installs made by the one-line installer (docs/install.md).</p>;
  }
  const a = u.autoUpdate;
  const helper = a?.command ?? "~/steward/steward";
  if (!a) {
    return (
      <div className="space-y-2">
        <p className="text-[13px] text-muted-foreground">Not set up on this server yet. Turn them on (a daily check that backs up, updates and rolls back if the new version isn't healthy):</p>
        <Command value={`${helper} auto-update on`} />
      </div>
    );
  }
  const result = a.lastResult ? RESULTS[a.lastResult] : null;
  return (
    <div className="space-y-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-2">
        <StatusDot tone={a.enabled ? "good" : "neutral"}>
          <span className="font-medium text-foreground">{a.enabled ? "On" : "Off"}</span>
        </StatusDot>
        {a.enabled && (
          <span className="text-muted-foreground">
            Daily{a.at ? ` around ${a.at} (server time)` : ""}
            {a.scheduler ? ` · ${SCHEDULER[a.scheduler] ?? a.scheduler}` : ""} · {POLICY[a.policy]}.
          </span>
        )}
      </div>
      {a.lastRun && (
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">Last run {relative(a.lastRun)}</span>
            {result && <Badge tone={result.tone}>{result.label}</Badge>}
          </div>
          {a.message && <p className="text-muted-foreground">{a.message}</p>}
          {a.backup && (
            <p className="text-muted-foreground">
              Backup taken first: <span className="font-mono text-[12px] break-all text-foreground">{a.backup}</span>
            </p>
          )}
        </div>
      )}
      <div className="space-y-1.5">
        <p className="text-xs text-muted-foreground">{a.enabled ? "Turn them off" : "Turn them on"} on the server:</p>
        <Command value={`${helper} auto-update ${a.enabled ? "off" : "on"}`} />
      </div>
    </div>
  );
}

function HowToUpdate({ u }: { u: UpdatesView }) {
  const tag = u.latest ? `v${u.latest}` : null;
  if (u.how === "installer") {
    return (
      <div className="space-y-2">
        <Command value={`${u.autoUpdate?.command ?? "~/steward/steward"} update`} />
        <p className="text-xs text-muted-foreground">Backs up the database, moves to the newest release, restarts and waits until it's healthy.</p>
      </div>
    );
  }
  if (u.how === "compose-source") {
    return (
      <div className="space-y-2">
        <Command value={`git pull && ./scripts/setup.sh`} />
        <p className="text-xs text-muted-foreground">In your Steward checkout. It rebuilds the image and restarts with your settings.</p>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <Command value={`# set STEWARD_VERSION=${tag ?? "<version>"} in your .env or platform, then:\ndocker compose pull && docker compose up -d`} />
      <p className="text-xs text-muted-foreground">Back up first. Migrations are backward compatible, so going back one release works too.</p>
    </div>
  );
}

/** Settings → Updates: versions, release notes (plain text), how to update, and the host's auto-update status. */
export function UpdatesSettings({ id }: { id: string }) {
  const qc = useQueryClient();
  const { data: u, error, isLoading } = useUpdates();
  const check = useMutation({
    mutationFn: () => api.post<UpdatesView>("/api/updates/check"),
    onSuccess: (d) => qc.setQueryData(["updates"], d),
  });
  return (
    <div id={id} className="scroll-mt-20 space-y-6">
      <SettingsCard
        title="Updates"
        description="New versions of Steward and how they reach this server. Steward can't update itself from inside its container (it has no access to Docker, on purpose), so updates run on the server."
        action={
          u?.checks === "on" ? (
            <Button variant="outline" size="sm" onClick={() => check.mutate()} loading={check.isPending}>
              <RefreshCw className="size-3.5" />
              Check now
            </Button>
          ) : undefined
        }
      >
        {isLoading || !u ? (
          error ? <ErrorNote error={error} /> : <Spinner />
        ) : (
          <div className="space-y-6">
            <div className="grid gap-4 sm:grid-cols-3">
              <Fact label="This server">
                <span className="tabular">v{u.current}</span>
                {u.build === "dev" && <Badge>dev build</Badge>}
              </Fact>
              <Fact label="Latest release">
                {u.latest ? <span className="tabular">v{u.latest}</span> : <span className="text-muted-foreground">Unknown</span>}
                {u.available ? <Badge tone="accent">Update available</Badge> : u.latest ? <Badge tone="good">Up to date</Badge> : null}
              </Fact>
              <Fact label="Last checked">
                {u.checks === "off" ? (
                  <span className="text-muted-foreground">Checks are off</span>
                ) : u.checkedAt ? (
                  <span className="font-normal">{relative(u.checkedAt)}</span>
                ) : (
                  <span className="font-normal text-muted-foreground">Not yet</span>
                )}
              </Fact>
            </div>
            {u.error && u.checks === "on" && <p className="text-xs text-muted-foreground">{CHECK_ERRORS[u.error]}</p>}
            <ErrorNote error={check.error} />

            {u.available && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[13px] font-medium">What's new in v{u.latest}</p>
                  {u.url && (
                    <a href={u.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs text-brand hover:underline">
                      Release on GitHub
                      <ExternalLink className="size-3" />
                    </a>
                  )}
                </div>
                {/* Notes come from the internet: plain text only, never HTML or markdown. */}
                {u.notes && <div className="max-h-64 overflow-y-auto rounded-md border bg-muted/30 px-3 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap text-muted-foreground">{u.notes}</div>}
              </div>
            )}

            <div className="space-y-2 border-t pt-5">
              <p className="text-[13px] font-medium">{u.available ? "Update now" : "How to update"}</p>
              <HowToUpdate u={u} />
            </div>

            <div className="space-y-2 border-t pt-5">
              <p className="text-[13px] font-medium">Automatic updates</p>
              <AutoUpdate u={u} />
            </div>
          </div>
        )}
      </SettingsCard>
      <ConfigForm section="updates" submitLabel="Save" title="Update checks" description="The only call Steward makes to GitHub: the latest release's version and notes. No data about you is sent." hint="Applies immediately." />
    </div>
  );
}

/** Sidebar footer item, shown only when a newer release exists. Opens Settings → Updates. */
export function UpdateAvailableItem() {
  const { data: u } = useUpdates();
  if (!u?.available || !u.latest) return null;
  const label = `Update available: v${u.latest}`;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        tooltip={label}
        className="text-muted-foreground"
        onClick={() => {
          navigate("/settings");
          setTimeout(() => document.getElementById("updates")?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
        }}
      >
        <ArrowUpCircle className="text-brand" />
        <span className="truncate text-[13px]">{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
