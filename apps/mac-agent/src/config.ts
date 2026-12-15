import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SCREENTIME_DB } from "./screentime.ts";
import type { Redaction } from "./summarise.ts";

export const DIR = join(homedir(), ".steward");
const CONFIG = join(DIR, "agent.json");
const STATE = join(DIR, "state.json");

export interface AgentConfig {
  server: string;
  token: string;
  device: string;
  activityWatchUrl: string;
  activityWatchApiKey?: string;
  screentimeDb: string;
  redact: Redaction;
}

export const DEFAULT_REDACT: Redaction = {
  // Time still counts (as "private"), but the name never leaves the Mac.
  apps: ["1Password", "1Password 7", "Bitwarden", "Keychain Access", "Passwords"],
  domains: [],
};

export function loadConfig(): AgentConfig {
  if (!existsSync(CONFIG)) throw new Error(`No config at ${CONFIG}. Run: steward-agent install --server <url> --token <token>`);
  const raw = JSON.parse(readFileSync(CONFIG, "utf8")) as Partial<AgentConfig>;
  if (!raw.server || !raw.token) throw new Error(`${CONFIG} needs "server" and "token"`);
  return {
    device: "Mac",
    activityWatchUrl: "http://localhost:5600/api/0",
    screentimeDb: DEFAULT_SCREENTIME_DB,
    ...raw,
    redact: { apps: [...DEFAULT_REDACT.apps, ...(raw.redact?.apps ?? [])], domains: [...(raw.redact?.domains ?? [])] },
  } as AgentConfig;
}

export function saveConfig(c: Partial<AgentConfig>): void {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG, JSON.stringify(c, null, 2));
  chmodSync(CONFIG, 0o600); // contains the device token
}

export function loadState(): { lastSync?: string } {
  try {
    return JSON.parse(readFileSync(STATE, "utf8")) as { lastSync?: string };
  } catch {
    return {};
  }
}
export function saveState(s: { lastSync: string }): void {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(STATE, JSON.stringify(s));
}
