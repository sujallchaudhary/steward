import { describe, expect, it } from "vitest";
import { advancePast, nextOccurrence, parseRecurrence } from "../src/planning/recurrence.ts";

const KOL = "Asia/Kolkata";
const NY = "America/New_York";
// Local 18:00 in Kolkata expressed as UTC.
const at = (isoLocalDate: string, tz = KOL, hhmm = "18:00") => {
  const offset = tz === KOL ? "+05:30" : "-05:00";
  return new Date(`${isoLocalDate}T${hhmm}:00${offset}`);
};
const localDay = (d: Date, tz = KOL) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);

describe("parseRecurrence", () => {
  it("parses the supported grammar", () => {
    expect(parseRecurrence("daily")).toEqual({ type: "daily", interval: 1 });
    expect(parseRecurrence("daily/3")).toEqual({ type: "daily", interval: 3 });
    expect(parseRecurrence("weekdays")).toEqual({ type: "weekly", interval: 1, weekdays: [1, 2, 3, 4, 5] });
    expect(parseRecurrence("weekly:TH,MO/2")).toEqual({ type: "weekly", interval: 2, weekdays: [1, 4] });
    expect(parseRecurrence("monthly:31")).toEqual({ type: "monthly", interval: 1, monthDay: 31 });
    expect(parseRecurrence("monthly:last")).toEqual({ type: "monthly_last_day", interval: 1 });
    expect(parseRecurrence("monthly:2th")).toEqual({ type: "monthly_weekday", interval: 1, weekOfMonth: 2, weekday: 4 });
  });
  it("rejects nonsense with a helpful message", () => {
    expect(() => parseRecurrence("fortnightly")).toThrow(/Use daily/);
    expect(() => parseRecurrence("weekly:")).toThrow(/needs days/);
    expect(() => parseRecurrence("daily/0")).toThrow();
  });
});

describe("nextOccurrence (Tududi edge cases)", () => {
  it("clamps month-end instead of overflowing (31 Jan → 28 Feb)", () => {
    const next = nextOccurrence(parseRecurrence("monthly:31"), at("2027-01-31"), KOL);
    expect(localDay(next)).toBe("2027-02-28");
    expect(localDay(nextOccurrence(parseRecurrence("monthly:31"), next, KOL))).toBe("2027-03-31");
  });

  it("keeps the local time of day across a DST change", () => {
    // 2027-03-14 is the US spring-forward date.
    const next = nextOccurrence(parseRecurrence("daily"), new Date("2027-03-13T09:00:00-05:00"), NY);
    expect(next.toISOString()).toBe("2027-03-14T13:00:00.000Z"); // 09:00 EDT
  });

  it("reads weekdays in the user's timezone", () => {
    // Tue 15 Dec 2026, 23:30 local = Tue 18:00 UTC; next weekday after Tuesday is Wed.
    const next = nextOccurrence(parseRecurrence("weekdays"), at("2026-12-15", KOL, "23:30"), KOL);
    expect(localDay(next)).toBe("2026-12-16");
  });

  it("walks multi-day weekly patterns and applies intervals at the end of a cycle", () => {
    const rule = parseRecurrence("weekly:MO,TH/2");
    const mon = at("2026-12-14");
    const thu = nextOccurrence(rule, mon, KOL);
    expect(localDay(thu)).toBe("2026-12-17");
    expect(localDay(nextOccurrence(rule, thu, KOL))).toBe("2026-12-28"); // skip a week
  });

  it("handles nth weekday and the last day of month", () => {
    expect(localDay(nextOccurrence(parseRecurrence("monthly:2TH"), at("2026-12-10"), KOL))).toBe("2027-01-14");
    expect(localDay(nextOccurrence(parseRecurrence("monthly:5FR"), at("2026-12-01"), KOL))).toBe("2027-01-29");
    expect(localDay(nextOccurrence(parseRecurrence("monthly:last"), at("2027-01-31"), KOL))).toBe("2027-02-28");
  });
});

describe("advancePast", () => {
  it("skips missed occurrences instead of stacking them", () => {
    const next = advancePast(parseRecurrence("daily"), at("2026-12-10"), at("2026-12-16", KOL, "12:00"), KOL);
    expect(localDay(next)).toBe("2026-12-16"); // today 18:00 is still in the future
  });
});
