import { describe, expect, it } from "vitest";
import { blockedSpans, dayRange, findFreeSlot, freeGaps, hhmmToMinute, minuteToHHmm } from "../src/planning/slots.ts";

const ev = (start: string, end: string, busy = true) => ({
  startMinute: hhmmToMinute(start),
  endMinute: hhmmToMinute(end),
  allDay: false,
  busy,
});

describe("slots (ported from Tududi)", () => {
  const events = [ev("10:00", "11:00"), ev("13:00", "13:30"), ev("15:00", "16:00", false)];
  const spans = blockedSpans([], events);
  const range = dayRange([], events);

  it("ignores free (non-busy) events", () => {
    expect(spans).toEqual([
      [600, 660],
      [780, 810],
    ]);
  });

  it("finds the first slot that fits, snapping to 15 minutes", () => {
    expect(minuteToHHmm(findFreeSlot(spans, 90, range, hhmmToMinute("09:07"))!)).toBe("11:00");
    expect(findFreeSlot(spans, 600, range, hhmmToMinute("09:00"))).toBeNull();
  });

  it("lists free gaps from now until the end of the day", () => {
    const gaps = freeGaps(spans, range, hhmmToMinute("09:50"), 30).map((g) => `${minuteToHHmm(g.start)}-${minuteToHHmm(g.end)}`);
    expect(gaps).toEqual(["11:00-13:00", "13:30-18:00"]);
  });
});
