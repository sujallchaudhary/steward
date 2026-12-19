#!/usr/bin/env -S node --import tsx
/**
 * steward-agent: runs on your Mac every 15 minutes (launchd).
 *   sync [--dry-run]                     summarise and send (dry-run prints exactly what would be sent)
 *   install --server URL --token T [--name "MacBook"]   save config + install the launchd job
 *   uninstall                            remove the launchd job
 *   status                               check ActivityWatch / Screen Time / server
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ActivityWatch, type AwEvent } from "./aw.ts";
import { type AgentConfig, DIR, loadConfig, loadState, saveConfig, saveState } from "./config.ts";
import { readPhoneSessions } from "./screentime.ts";
import { type Block, summariseMac, summariseScreenTime } from "./summarise.ts";

const VERSION = "0.1.0";
const LABEL = "app.steward.agent";
type SourceHealth = { status: "ok" | "stale" | "error" | "missing"; detail?: string; lastEventAt?: string | null };

async function collect(cfg: AgentConfig, from: Date, to: Date) {
  const health: Record<string, SourceHealth> = {};
  const blocks: Block[] = [];

  // --- ActivityWatch (this Mac) ---
  const aw = new ActivityWatch(cfg.activityWatchUrl, cfg.activityWatchApiKey);
  try {
    const buckets = await aw.buckets();
    const ids = Object.keys(buckets);
    const windowBucket = ids.find((id) => id.startsWith("aw-watcher-window_"));
    if (!windowBucket) {
      health.activitywatch = { status: "error", detail: "No window watcher bucket. Is aw-watcher-window running, with Accessibility permission?" };
    } else {
      const windows = await aw.activeWindows(from, to);
      const webIds = ids.filter((id) => id.startsWith("aw-watcher-web"));
      const web: AwEvent[] = [];
      for (const id of webIds) web.push(...(await aw.activeWeb(id, from, to)));
      blocks.push(...summariseMac(windows, web, cfg.device, cfg.redact));
      const last = buckets[windowBucket]?.last_updated ?? null;
      const ageMin = last ? (Date.now() - Date.parse(last)) / 60_000 : Infinity;
      health.activitywatch = ageMin > 120
        ? { status: "stale", detail: "No new window events for 2h+. Check System Settings → Privacy & Security → Accessibility.", lastEventAt: last }
        : { status: "ok", lastEventAt: last };
      health.browser = webIds.length
        ? { status: "ok" }
        : { status: "missing", detail: "Install the aw-watcher-web browser extension to see which sites you use." };
    }
  } catch (err) {
    const msg = (err as Error).message;
    // "fetch failed" = nothing listening on the port: ActivityWatch isn't installed or isn't open.
    health.activitywatch = {
      status: "error",
      detail: /fetch failed|ECONNREFUSED/i.test(msg)
        ? `ActivityWatch isn't running at ${cfg.activityWatchUrl.replace(/\/api\/0\/?$/, "")}. Install it with "brew install --cask activitywatch", open it and allow it to start at login (see docs/TRACKING.md).`
        : `ActivityWatch unreachable (${msg}). Is it running?`,
    };
  }

  // --- iPhone Screen Time (via the screentime tool's SQLite) ---
  try {
    // Biome sync lags by hours: always re-read the last 48h; the server de-duplicates.
    const since = new Date(Math.min(from.getTime(), Date.now() - 48 * 3_600_000));
    const { sessions, latest } = readPhoneSessions(cfg.screentimeDb, since);
    blocks.push(...summariseScreenTime(sessions, cfg.redact));
    const ageH = latest ? (Date.now() - Date.parse(latest.includes("Z") ? latest : `${latest}Z`)) / 3_600_000 : Infinity;
    health.screentime = ageH > 36
      ? { status: "stale", detail: "No iPhone data for 36h+. Check Screen Time → Share Across Devices, and Full Disk Access for the screentime tool.", lastEventAt: latest }
      : { status: "ok", lastEventAt: latest };
  } catch (err) {
    const msg = (err as Error).message;
    health.screentime = {
      status: "missing",
      detail: msg.startsWith("not found:")
        ? "iPhone Screen Time is optional and not set up: install the screentime tool (uv tool install …, then screentime setup) and turn on Share Across Devices on the iPhone. Steps in docs/TRACKING.md."
        : `iPhone Screen Time not available (${msg}). See docs/TRACKING.md.`,
    };
  }
  return { blocks, health };
}

async function sync(dryRun: boolean) {
  const cfg = loadConfig();
  const to = new Date();
  const last = loadState().lastSync;
  // Re-send the last 45 minutes so partially-filled slots get completed (idempotent on the server).
  const from = new Date(Math.max(last ? Date.parse(last) - 45 * 60_000 : 0, to.getTime() - 24 * 3_600_000));
  const { blocks, health } = await collect(cfg, from, to);
  const body = { blocks, health: { sources: health, agentVersion: VERSION } };
  if (dryRun) {
    console.log(JSON.stringify(body, null, 2));
    console.log(`\n${blocks.length} blocks would be sent to ${cfg.server}. Nothing was sent.`);
    return;
  }
  const res = await fetch(`${cfg.server.replace(/\/$/, "")}/ingest/activity`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`server said ${res.status}: ${await res.text()}`);
  saveState({ lastSync: to.toISOString() });
  console.log(`${to.toISOString()} sent ${blocks.length} blocks: ${await res.text()}`);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function plistPath() {
  return join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
}

function install() {
  const server = arg("server");
  const token = arg("token");
  if (!server || !token) throw new Error("usage: steward-agent install --server https://your-steward --token stw_mac_…");
  saveConfig({ server, token, device: arg("name") ?? "Mac", redact: { apps: [], domains: [] } });
  const here = fileURLToPath(new URL(".", import.meta.url));
  const tsxCli = fileURLToPath(new URL("../../../node_modules/tsx/dist/cli.mjs", import.meta.url));
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${process.execPath}</string><string>${tsxCli}</string><string>${join(here, "index.ts")}</string><string>sync</string>
  </array>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${join(DIR, "agent.log")}</string>
  <key>StandardErrorPath</key><string>${join(DIR, "agent.log")}</string>
</dict></plist>`;
  writeFileSync(plistPath(), plist);
  const domain = `gui/${userInfo().uid}`;
  try {
    execFileSync("launchctl", ["bootout", domain, plistPath()], { stdio: "ignore" });
  } catch {}
  execFileSync("launchctl", ["bootstrap", domain, plistPath()]);
  console.log(`Installed. Syncing every 15 minutes; log: ${join(DIR, "agent.log")}\nPreview what is sent: steward-agent sync --dry-run`);
}

function uninstall() {
  try {
    execFileSync("launchctl", ["bootout", `gui/${userInfo().uid}`, plistPath()], { stdio: "ignore" });
  } catch {}
  if (existsSync(plistPath())) rmSync(plistPath());
  console.log("Uninstalled the launchd job. Config left in ~/.steward (delete it to remove the token).");
}

async function status() {
  const cfg = loadConfig();
  const to = new Date();
  const { blocks, health } = await collect(cfg, new Date(to.getTime() - 3_600_000), to);
  for (const [k, v] of Object.entries(health)) console.log(`${v.status === "ok" ? "✓" : "✗"} ${k}: ${v.status}${v.detail ? `: ${v.detail}` : ""}`);
  console.log(`last hour: ${blocks.length} blocks`);
  const res = await fetch(`${cfg.server.replace(/\/$/, "")}/health`).catch(() => null);
  console.log(`${res?.ok ? "✓" : "✗"} server ${cfg.server}`);
}

const cmd = process.argv[2] ?? "sync";
const run = { sync: () => sync(process.argv.includes("--dry-run")), install, uninstall, status }[cmd];
if (!run) {
  console.error("commands: sync [--dry-run] | install --server URL --token T [--name N] | uninstall | status");
  process.exit(2);
}
Promise.resolve(run()).catch((err) => {
  console.error(`steward-agent ${cmd} failed: ${(err as Error).message}`);
  process.exit(1);
});
