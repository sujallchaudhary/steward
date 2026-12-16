import { TZDate } from "@date-fns/tz";
import { addMinutes, differenceInCalendarDays, format } from "date-fns";

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Old IANA names that browsers and Node (ICU) still report, mapped to the current names.
 * Postgres builds that use newer system tzdata (e.g. Debian's, where these moved to the optional
 * tzdata-legacy package) reject the old ones ("time zone "Asia/Calcutta" not recognized").
 */
const LEGACY_TIMEZONES: Record<string, string> = {
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Asia/Dacca": "Asia/Dhaka",
  "Asia/Thimbu": "Asia/Thimphu",
  "Asia/Ujung_Pandang": "Asia/Makassar",
  "Asia/Ulan_Bator": "Asia/Ulaanbaatar",
  "Asia/Chongqing": "Asia/Shanghai",
  "Asia/Chungking": "Asia/Shanghai",
  "Asia/Harbin": "Asia/Shanghai",
  "Asia/Kashgar": "Asia/Urumqi",
  "Asia/Tel_Aviv": "Asia/Jerusalem",
  "Asia/Istanbul": "Europe/Istanbul",
  "Europe/Kiev": "Europe/Kyiv",
  "Europe/Uzhgorod": "Europe/Kyiv",
  "Europe/Zaporozhye": "Europe/Kyiv",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Africa/Asmera": "Africa/Asmara",
  "America/Godthab": "America/Nuuk",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Mendoza": "America/Argentina/Mendoza",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Coral_Harbour": "America/Atikokan",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
  "US/Eastern": "America/New_York",
  "US/Central": "America/Chicago",
  "US/Mountain": "America/Denver",
  "US/Pacific": "America/Los_Angeles",
  "US/Alaska": "America/Anchorage",
  "US/Hawaii": "Pacific/Honolulu",
  "US/Arizona": "America/Phoenix",
  "Canada/Eastern": "America/Toronto",
  "Canada/Pacific": "America/Vancouver",
  "Australia/ACT": "Australia/Sydney",
  "Australia/NSW": "Australia/Sydney",
  "GB": "Europe/London",
  "Japan": "Asia/Tokyo",
  "Singapore": "Asia/Singapore",
  "Hongkong": "Asia/Hong_Kong",
  "PRC": "Asia/Shanghai",
  "ROK": "Asia/Seoul",
  "Etc/UTC": "UTC",
  "Etc/GMT": "UTC",
  "GMT": "UTC",
  "Universal": "UTC",
  "Zulu": "UTC",
};

/** The current IANA name for a timezone (old aliases like "Asia/Calcutta" → "Asia/Kolkata"). */
export function canonicalTimezone(tz: string): string {
  return LEGACY_TIMEZONES[tz.trim()] ?? tz.trim();
}

/** "2026-12-16" in the user's timezone. */
export function localDate(now: Date, tz: string): string {
  return format(new TZDate(now, tz), "yyyy-MM-dd");
}

/** "Wed 16 Dec 2026, 14:05" in the user's timezone. */
export function formatLocal(when: Date, tz: string): string {
  return format(new TZDate(when, tz), "EEE d MMM yyyy, HH:mm");
}

/** Short relative-friendly local format: "Thu 17 Dec 09:00". */
export function formatLocalShort(when: Date, tz: string): string {
  return format(new TZDate(when, tz), "EEE d MMM HH:mm");
}

/** Build a UTC Date from a local date ("yyyy-MM-dd") and time ("HH:mm") in tz. */
export function localToDate(day: string, time: string, tz: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  if ([y, m, d, hh, mm].some((n) => n === undefined || Number.isNaN(n))) {
    throw new Error(`Invalid local date/time: ${day} ${time}`);
  }
  return new Date(new TZDate(y!, m! - 1, d!, hh!, mm!, tz).getTime());
}

/**
 * Parse a human/LLM-supplied datetime. Accepts full ISO with offset ("2026-12-17T09:00:00+05:30"),
 * or local forms interpreted in tz: "2026-12-17", "2026-12-17 09:00", "2026-12-17T09:00".
 * Date-only values resolve to 23:59 local (end of that day) — appropriate for deadlines.
 */
export function parseUserDateTime(input: string, tz: string): Date {
  const s = input.trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) throw new Error(`Invalid datetime: ${input}`);
    return d;
  }
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}:\d{2}))?(?::\d{2})?$/);
  if (!m) throw new Error(`Unrecognized datetime "${input}". Use YYYY-MM-DD or YYYY-MM-DDTHH:mm.`);
  return localToDate(m[1]!, m[2] ?? "23:59", tz);
}

/** Parse "90m", "2h", "1h30m", "1.5h", "45" (minutes). Returns minutes or null. */
export function parseDuration(input: string): number | null {
  const s = input.trim().toLowerCase().replace(/\s+/g, "");
  if (/^\d+$/.test(s)) return Number(s);
  const m = s.match(/^(?:(\d+(?:\.\d+)?)h(?:ours?|rs?)?)?(?:(\d+)m(?:in(?:utes?|s)?)?)?$/);
  if (!m || (!m[1] && !m[2])) return null;
  const minutes = Math.round(Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0));
  return minutes > 0 ? minutes : null;
}

export function addMinutesTo(date: Date, minutes: number): Date {
  return addMinutes(date, minutes);
}

/** Whole calendar days from `from` to `to` in tz (negative if `to` is before). */
export function calendarDaysBetween(from: Date, to: Date, tz: string): number {
  return differenceInCalendarDays(new TZDate(to, tz), new TZDate(from, tz));
}
