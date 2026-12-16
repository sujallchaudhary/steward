import { describe, expect, it } from "vitest";
import { parseClockRange, parseClockTime } from "../src/planning/clock.ts";

const h = (hh: number, mm = 0) => hh * 60 + mm;
// Up at 07:30, bed at 23:30; it's 10:00.
const ctx = { minuteNow: h(10), wake: h(7, 30), sleep: h(23, 30) };

describe("clock times from chat", () => {
  it("reads 24-hour, am/pm and named times literally", () => {
    expect(parseClockTime("18:00", ctx)).toBe(h(18));
    expect(parseClockTime("06:00", ctx)).toBe(h(6));
    expect(parseClockTime("1830", ctx)).toBe(h(18, 30));
    expect(parseClockTime("6pm", ctx)).toBe(h(18));
    expect(parseClockTime("6 am", ctx)).toBe(h(6));
    expect(parseClockTime("3:15 PM", ctx)).toBe(h(15, 15));
    expect(parseClockTime("12am", ctx)).toBe(0);
    expect(parseClockTime("12pm", ctx)).toBe(h(12));
    expect(parseClockTime("noon", ctx)).toBe(h(12));
    expect(parseClockTime("25:00", ctx)).toBeNull();
    expect(parseClockTime("soon", ctx)).toBeNull();
  });

  it("interprets a bare hour as the daytime one", () => {
    expect(parseClockTime("6", ctx)).toBe(h(18)); // before wake → evening
    expect(parseClockTime("1:30", ctx)).toBe(h(13, 30));
    expect(parseClockTime("11", ctx)).toBe(h(11)); // still ahead this morning
    expect(parseClockTime("9", ctx)).toBe(h(21)); // 9am has passed → 21:00
    expect(parseClockTime("9", { ...ctx, minuteNow: h(8) })).toBe(h(9));
    expect(parseClockTime("12", ctx)).toBe(h(12));
  });

  it("reads ranges, carrying am/pm from the end", () => {
    expect(parseClockRange("4–5pm", ctx)).toEqual({ start: h(16), end: h(17) });
    expect(parseClockRange("4-5", ctx)).toEqual({ start: h(16), end: h(17) });
    expect(parseClockRange("11 to 1pm", ctx)).toEqual({ start: h(11), end: h(13) });
    expect(parseClockRange("11-1", ctx)).toEqual({ start: h(11), end: h(13) });
    expect(parseClockRange("16:00-17:30", ctx)).toEqual({ start: h(16), end: h(17, 30) });
    expect(parseClockRange("6pm", ctx)).toEqual({ start: h(18) });
    expect(parseClockRange("5pm-4pm", ctx)).toBeNull();
  });
});
