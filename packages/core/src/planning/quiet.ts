/**
 * Quiet hours: when Steward must not send unsolicited messages.
 *
 * Adapted from nod (https://github.com/n8n-io/nod, src/server/preferences.ts `isQuietTime` /
 * `deliveryTime`), Apache-2.0, Copyright 2026 n8n GmbH. See THIRD_PARTY_NOTICES.md.
 */
import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";

export interface QuietHours {
  /** "HH:mm" local. start === end disables quiet hours. */
  start: string;
  end: string;
}

const localHHmm = (when: Date, tz: string) => format(new TZDate(when, tz), "HH:mm");

/** True if `now` falls inside quiet hours (handles windows that cross midnight, e.g. 22:30–08:00). */
export function isQuietTime(quiet: QuietHours, tz: string, now: Date): boolean {
  const { start, end } = quiet;
  if (start === end) return false;
  const current = localHHmm(now, tz);
  return start < end ? current >= start && current < end : current >= start || current < end;
}

/** Earliest moment at or after `now` that is outside quiet hours (searches 48h), or null. */
export function nextDeliveryTime(quiet: QuietHours, tz: string, now: Date): Date | null {
  const minute = 60_000;
  const t0 = now.getTime();
  for (let t = t0 - (t0 % minute); t < t0 + 2880 * minute; t += minute) {
    if (!isQuietTime(quiet, tz, new Date(t))) return new Date(Math.max(t, t0));
  }
  return null;
}
