import { describe, expect, it } from "vitest";
import {
  type ActivitySlot,
  DEFAULT_LUNCH,
  learnLunchFromActivity,
  learnLunchFromCalendar,
  learnWorkEnd,
  resolveRhythm,
  rhythmLine,
  workEndFrom,
} from "../src/planning/rhythm.ts";

const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));

/** A workday of 15-minute slots: focused work from `from` to `to`, idle during `gap`. */
function day(d: string, dow: number, from: string, to: string, gap?: [string, string]): ActivitySlot[] {
  const out: ActivitySlot[] = [];
  for (let m = hm(from); m < hm(to); m += 15) {
    if (gap && m >= hm(gap[0]) && m < hm(gap[1])) continue;
    out.push({ day: d, dow, start: m, minutes: 15, work: 800, focus: 800 });
  }
  return out;
}
const weekdays = (n: number, f: (d: string, dow: number, i: number) => ActivitySlot[]) =>
  Array.from({ length: n }, (_, i) => f(`2026-12-${String(i + 1).padStart(2, "0")}`, (i % 5) + 1, i)).flat();

const settings = { wakeTime: "07:30", sleepTime: "23:30" };
const none = { activityLunch: null, calendarLunch: null, workEnd: null };

describe("lunch from activity", () => {
  it("is the typical idle gap around midday, once there are 5+ weekdays of it", () => {
    const gaps: Array<[string, string]> = [["13:00", "13:45"], ["13:15", "14:00"], ["13:15", "13:45"], ["13:00", "14:00"], ["13:30", "14:15"]];
    expect(learnLunchFromActivity(weekdays(4, (d, dow, i) => day(d, dow, "09:00", "18:00", gaps[i])))).toBeNull();
    expect(learnLunchFromActivity(weekdays(5, (d, dow, i) => day(d, dow, "09:00", "18:00", gaps[i])))).toEqual({ start: hm("13:15"), minutes: 45, days: 5, source: "activity" });
  });

  it("ignores weekends, gaps outside midday, too-short pauses and the end of the day", () => {
    const weekend = Array.from({ length: 6 }, (_, i) => day(`2026-11-0${i + 1}`, 6 + (i % 2), "09:00", "18:00", ["12:00", "13:00"])).flat();
    const early = weekdays(6, (d, dow) => day(d, dow, "08:00", "18:00", ["09:30", "10:30"]));
    const coffee = weekdays(6, (d, dow) => day(d, dow, "08:00", "18:00", ["12:00", "12:15"]));
    const stopsAtNoon = weekdays(6, (d, dow) => day(d, dow, "08:00", "12:00"));
    for (const slots of [weekend, early, coffee, stopsAtNoon]) expect(learnLunchFromActivity(slots)).toBeNull();
  });
});

describe("lunch from the calendar", () => {
  it("needs a lunch event around midday on 3+ different days", () => {
    const ev = (day: string, start: string, minutes = 60) => ({ day, start: hm(start), minutes });
    expect(learnLunchFromCalendar([ev("2026-12-01", "12:30"), ev("2026-12-02", "12:30")])).toBeNull();
    expect(learnLunchFromCalendar([ev("2026-12-01", "12:30"), ev("2026-12-01", "13:00"), ev("2026-12-02", "08:00")])).toBeNull();
    expect(learnLunchFromCalendar([ev("2026-12-01", "12:30"), ev("2026-12-02", "13:00"), ev("2026-12-03", "12:30", 45)])).toEqual({ start: hm("12:30"), minutes: 60, days: 3, source: "calendar" });
  });
});

describe("end of the working day", () => {
  it("is the median end of the last focused slot on 5+ weekdays", () => {
    const ends = ["18:00", "18:30", "18:30", "19:00", "17:45"];
    expect(learnWorkEnd(weekdays(4, (d, dow, i) => day(d, dow, "09:00", ends[i]!)))).toBeNull();
    expect(learnWorkEnd(weekdays(5, (d, dow, i) => day(d, dow, "09:00", ends[i]!)))).toEqual({ minute: hm("18:30"), days: 5 });
    // Days with under 30 minutes of focused work don't count.
    expect(learnWorkEnd(weekdays(6, (d, dow) => day(d, dow, "09:00", "09:15")))).toBeNull();
  });
});

describe("resolving the rhythm", () => {
  it("uses the old defaults until something is learned", () => {
    const r = resolveRhythm(settings, none);
    expect(r.lunch).toEqual({ start: DEFAULT_LUNCH.start, minutes: 45, earliest: hm("12:30"), latest: hm("14:30"), source: "default" });
    expect(r.workEnd).toEqual({ minute: hm("22:30"), source: "default" });
    expect(rhythmLine(r)).toBe("lunch ~12:30 for 45 min (assumed), work ends ~22:30 (assumed)");
  });

  it("prefers calendar lunches over activity, and settings over both, field by field", () => {
    const activityLunch = { start: hm("13:15"), minutes: 40, days: 8, source: "activity" as const };
    const calendarLunch = { start: hm("12:00"), minutes: 60, days: 4, source: "calendar" as const };
    const workEnd = { minute: hm("18:30"), days: 9 };
    expect(resolveRhythm(settings, { ...none, activityLunch, workEnd })).toMatchObject({
      lunch: { start: hm("13:15"), minutes: 40, earliest: hm("13:15"), latest: hm("14:55"), source: "activity" },
      workEnd: { minute: hm("18:30"), source: "activity" },
    });
    expect(resolveRhythm(settings, { activityLunch, calendarLunch, workEnd }).lunch.source).toBe("calendar");

    const r = resolveRhythm({ ...settings, lunchStart: "12:45", workEndTime: "17:00" }, { activityLunch, calendarLunch: null, workEnd });
    expect(r.lunch).toMatchObject({ start: hm("12:45"), minutes: 40, source: "override" }); // length still learned
    expect(r.workEnd).toEqual({ minute: hm("17:00"), source: "override" });
    expect(r.learned).toEqual({ lunch: activityLunch, workEnd }); // hints still show what was learned

    // Cleared overrides (null) fall back to the learned values.
    expect(resolveRhythm({ ...settings, lunchStart: null, lunchMinutes: null, workEndTime: null }, { ...none, activityLunch, workEnd }).lunch.source).toBe("activity");
  });

  it("keeps a learned end of day within waking hours, and lets the evening run on when replanning late", () => {
    expect(resolveRhythm({ wakeTime: "07:30", sleepTime: "22:00" }, { ...none, workEnd: { minute: hm("23:45"), days: 5 } }).workEnd.minute).toBe(hm("22:00"));
    const r = resolveRhythm(settings, { ...none, workEnd: { minute: hm("18:00"), days: 5 } });
    expect(workEndFrom(r, settings, hm("10:00"))).toEqual({ minute: hm("18:00"), source: "activity" });
    expect(workEndFrom(r, settings, hm("17:30"))).toEqual({ minute: hm("22:30"), source: "default" });
    const set = resolveRhythm({ ...settings, workEndTime: "18:00" }, none);
    expect(workEndFrom(set, settings, hm("17:30"))).toEqual({ minute: hm("18:00"), source: "override" });
  });
});

describe("implausible learned end of day", () => {
  it("ignores a learned end of day less than 6 hours after waking (partial tracking)", async () => {
    const { resolveRhythm } = await import("../src/planning/rhythm.ts");
    const settings = { wakeTime: "07:00", sleepTime: "23:30" } as never;
    const early = resolveRhythm(settings, { activityLunch: null, calendarLunch: null, workEnd: { minute: 11 * 60 + 15, days: 5 } as never });
    expect(early.workEnd.source).toBe("default");
    expect(early.learned.workEnd).toBeNull();
    const real = resolveRhythm(settings, { activityLunch: null, calendarLunch: null, workEnd: { minute: 18 * 60 + 30, days: 5 } as never });
    expect(real.workEnd).toMatchObject({ minute: 18 * 60 + 30, source: "activity" });
  });
});

