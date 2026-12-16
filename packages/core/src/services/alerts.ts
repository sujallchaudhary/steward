/**
 * Failure alerts: tell the user once, then stay quiet. Each problem has a stable key
 * ("job:calendar-sync", "telegram", "budget"…); after one message the key cools down for 24 hours.
 * Sends are logged in the nudges table (type "alert", key `alert:<key>`), so the cooldown survives restarts.
 */
import { and, desc, eq, gt } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { nudges } from "../db/schema.ts";
import { logNudge } from "./matters.ts";

export const ALERT_COOLDOWN_MS = 24 * 60 * 60_000;
const nudgeKey = (key: string) => `alert:${key}`;

/** When the user was last told about `key`, if within the cooldown window. */
export async function lastAlertAt(db: DB, key: string, now: Date, cooldownMs = ALERT_COOLDOWN_MS): Promise<Date | null> {
  const [row] = await db
    .select({ sentAt: nudges.sentAt })
    .from(nudges)
    .where(and(eq(nudges.matterKey, nudgeKey(key)), gt(nudges.sentAt, new Date(now.getTime() - cooldownMs))))
    .orderBy(desc(nudges.sentAt))
    .limit(1);
  return row?.sentAt ?? null;
}

export async function alertCoolingDown(db: DB, key: string, now: Date, cooldownMs = ALERT_COOLDOWN_MS): Promise<boolean> {
  return (await lastAlertAt(db, key, now, cooldownMs)) !== null;
}

export async function logAlert(db: DB, key: string, message: string, now: Date, telegramMessageId?: number): Promise<void> {
  await logNudge(db, { type: "alert", key: nudgeKey(key), message, sentAt: now, telegramMessageId });
}
