/**
 * Reads iPhone app sessions from nichtlegacy/screentime's local SQLite (it parses the Biome
 * Screen Time streams that sync to the Mac with "Share Across Devices"). Read-only.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_SCREENTIME_DB = join(homedir(), "Library", "Application Support", "screentime", "screentime.db");

export interface PhoneSession {
  startedAt: string;
  seconds: number;
  bundleId: string;
  device: string;
}

export function readPhoneSessions(path: string, since: Date): { sessions: PhoneSession[]; latest: string | null } {
  if (!existsSync(path)) throw new Error(`not found: ${path}`);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT e.started_at_utc AS startedAt, e.duration_s AS seconds, e.bundle_id AS bundleId, d.name AS device
           FROM screen_events e JOIN devices d ON d.device_id = e.device_id
          WHERE d.platform <> 'mac' AND e.started_at_utc >= ?
          ORDER BY e.started_at_utc`,
      )
      .all(since.toISOString()) as unknown as PhoneSession[];
    const latest = db
      .prepare(`SELECT max(e.started_at_utc) AS m FROM screen_events e JOIN devices d ON d.device_id = e.device_id WHERE d.platform <> 'mac'`)
      .get() as { m: string | null } | undefined;
    return { sessions: rows.map((r) => ({ ...r, startedAt: normaliseIso(r.startedAt) })), latest: latest?.m ?? null };
  } finally {
    db.close();
  }
}

/** The tool stores UTC timestamps; make sure they parse as UTC even without an explicit offset. */
const normaliseIso = (s: string) => (/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s.replace(" ", "T")}Z`);
