import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../src/testing.ts";
import type { DB } from "../src/db/client.ts";
import { modes, type StoredSchedule } from "../src/db/schema.ts";
import { updateProfile } from "../src/services/profile.ts";
import { createTask, updateTask } from "../src/services/tasks.ts";
import { savePlan } from "../src/services/plans.ts";
import { buildDayContext } from "../src/services/today.ts";
import { upsertCalendarEvents } from "../src/services/calendar.ts";
import { attachSchedule } from "../src/services/schedule.ts";
import { deadlineRisks, getOutlook, planTaskSoon, riskSummary, tentativeDayFor } from "../src/services/outlook.ts";
import { detectMatters } from "../src/services/detectors.ts";
import { upsertMatter } from "../src/services/matters.ts";
import { createReminder } from "../src/services/reminders.ts";
import { type OutlookDayInput, type OutlookWork, classifyDeadlines, overcommitLines, planOutlook } from "../src/planning/outlook.ts";

// ---------- Pure ----------

describe("planOutlook (pure roll-forward)", () => {
  const day = (date: string, end = 12 * 60): OutlookDayInput => ({ date, range: { start: 9 * 60, end }, busy: [], energyAt: () => "medium", lunch: null, pins: [] });
  const w = (key: string, minutes: number, rank: number, extra: Partial<OutlookWork> = {}): OutlookWork => ({ key, title: key, minutes, energy: "medium", rank, ...extra });

  it("rolls what doesn't fit to the next day it fits, reports missed deadlines on their day and never-fits on the last", () => {
    const days = [day("2026-12-17"), day("2026-12-18"), day("2026-12-19", 14 * 60)];
    const r = planOutlook(days, [
      w("A", 120, 0),
      w("B", 90, 1), // A takes Thu morning: B rolls to Fri
      w("D", 150, 2, { dueDay: "2026-12-17", dueMinute: 10 * 60 }), // can't be done by Thu 10:00
      w("E", 240, 3), // more than any day holds (with breaks between parts)
      w("F", 30, 4, { availableFrom: "2026-12-19" }), // planned for Sat: not before, though Thu has room
    ]);
    expect(r.placedOn).toEqual({ A: "2026-12-17", B: "2026-12-18", D: "2026-12-19", F: "2026-12-19" });
    expect(r.days[0]!.unscheduled).toEqual([{ key: "D", title: "D", minutes: 150, reason: "no room before its deadline (Thu 10:00)" }]);
    expect(r.days[1]!.unscheduled).toEqual([]);
    expect(r.days[2]!.unscheduled.map((u) => [u.key, u.reason])).toEqual([["E", "doesn't fit in the next 3 days"]]);
    // Each day is a real timetable: blocks carry the scheduler's why.
    const a = r.days[0]!.blocks.filter((b) => b.title === "A");
    expect(a[0]!.start).toBe(9 * 60);
    expect(a.reduce((n, b) => n + b.end - b.start, 0)).toBe(120); // split into ≤90-minute parts, as today's are
    expect(r.days[0]!.blocks.every((b) => typeof b.why === "string")).toBe(true);
  });
});

describe("classifyDeadlines (pure risk)", () => {
  it("is wont_fit without room, at_risk with thin slack, on_track otherwise (deadlines compete, earliest first)", () => {
    const D = 24 * 60;
    const free: Array<[number, number]> = [[9 * 60, 17 * 60], [D + 9 * 60, D + 17 * 60]];
    const r = classifyDeadlines(
      [
        { key: "W", minutes: 240, due: 10 * 60 }, // 60 free minutes before 10:00
        { key: "Y", minutes: 360, due: 17 * 60 }, // fits today, with little to spare
        { key: "Z", minutes: 60, due: D + 17 * 60 }, // tomorrow has all day
      ],
      { from: 9 * 60, free },
    );
    const by = Object.fromEntries(r.map((x) => [x.key, x]));
    expect(by.W!.status).toBe("wont_fit");
    expect(by.W!.capacityBefore).toBe(60);
    expect(by.Y!.status).toBe("at_risk");
    expect(by.Y!.firstStart).toBe(9 * 60);
    expect(by.Z!.status).toBe("on_track");
  });
});

describe("overcommitLines (brief guard)", () => {
  it("says what doesn't fit today and where the outlook put it, with code-built numbers", () => {
    const text = overcommitLines(
      { unscheduled: [{ key: "t1", title: "Tax filing", minutes: 90 }, { key: "t2", title: "Garage", minutes: 150 }], freeMinutes: 360, plannedMinutes: 330 },
      (u) => (u.key === "t1" ? "2026-12-17" : undefined),
    );
    expect(text).toBe("Doesn't fit today (≈9 h 30 of work, ≈6 h free):\n• Tax filing (≈90 min) → tentatively Thu\n• Garage (≈2 h 30) → no room this week");
    expect(overcommitLines({ unscheduled: [], freeMinutes: 60, plannedMinutes: 30 }, () => undefined)).toBe("");
  });
});

// ---------- Services (PGlite, injected now) ----------

let db: DB;
let close: () => Promise<void>;
// Wednesday 16 Dec 2026, Asia/Kolkata (UTC+5:30).
const at = (hhmm: string, dayOffset = 0) => new Date(`2026-12-${16 + dayOffset}T${hhmm}:00+05:30`);
const NOW = at("09:00");

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata", settings: { wakeTime: "07:30", sleepTime: "23:30" } });
});
afterEach(() => close());

const event = (id: string, start: Date, end: Date, summary = "Busy") => ({ id: `cal:${id}`, calendarId: "cal", summary, start, end });
const stored = (unscheduled: StoredSchedule["unscheduled"]): StoredSchedule => ({
  blocks: [],
  unscheduled,
  freeMinutes: 0,
  plannedMinutes: 0,
  pace: { multiplier: 1, samples: 0 },
  energy: { source: "default", bestHours: "08:30–11:30" },
  builtAt: NOW.toISOString(),
  from: 9 * 60,
});

describe("getOutlook", () => {
  it("rolls today's leftovers first, then upcoming work, into the next days they fit; cached by input hash", async () => {
    // Thursday is nearly full: only 21:15–22:30 is free (work ends 22:30, an hour before bed).
    await upsertCalendarEvents(db, [event("thu", at("07:30", 1), at("21:00", 1), "Offsite")]);
    const backlog = await createTask(db, { title: "Email backlog", estMin: 60 }, NOW);
    const report = await createTask(db, { title: "Quarterly report", estMin: 120, dueAt: at("18:00", 2) }, NOW);
    const slides = await createTask(db, { title: "Slides", estMin: 60, scheduledFor: "2026-12-17" }, NOW);
    await createTask(db, { title: "Someday idea", estMin: 30 }, NOW); // no date: not part of the week
    const plan = await savePlan(db, "2026-12-16", { priorities: [{ taskId: backlog.id, title: backlog.title }] });
    await attachSchedule(db, plan.id, stored([{ key: backlog.id, title: backlog.title, minutes: 60, reason: "no free 60 min left today" }]));

    const ctx = await buildDayContext(db, NOW);
    const o = await getOutlook(db, ctx);
    expect(o.days.map((d) => d.date)).toEqual(["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22"]);
    expect(tentativeDayFor(o, { key: backlog.id, title: backlog.title })).toBe("2026-12-17"); // today's leftover goes first
    const thu = o.days[0]!.blocks.find((b) => b.taskId === backlog.id)!;
    expect(thu.start).toBeGreaterThanOrEqual(21 * 60);
    expect(tentativeDayFor(o, { key: slides.id, title: slides.title })).toBe("2026-12-18"); // no room left Thu
    expect(tentativeDayFor(o, { key: report.id, title: report.title })).toBe("2026-12-18");
    expect(o.days.some((d) => d.blocks.some((b) => b.title === "Someday idea"))).toBe(false);
    expect(o.wontFit).toEqual([]);
    expect(o.today).toMatchObject({ date: "2026-12-16", unscheduled: [{ key: backlog.id }] });

    // Same inputs later: read from schedule_outlook, not rebuilt.
    const again = await getOutlook(db, await buildDayContext(db, at("09:20")));
    expect(again.computedAt).toBe(o.computedAt);
    expect(again.days).toEqual(o.days);
    // A change to the work rebuilds it.
    await updateTask(db, report.id, { estMin: 90 }, at("09:25"));
    const rebuilt = await getOutlook(db, await buildDayContext(db, at("09:30")));
    expect(rebuilt.computedAt).toBe(at("09:30").toISOString());
  });

  it("reports work that can't make its deadline in the horizon", async () => {
    // Thursday fully booked, and the report is due Thursday evening.
    await upsertCalendarEvents(db, [event("thu", at("07:00", 1), at("23:00", 1))]);
    const t = await createTask(db, { title: "Grant application", estMin: 120, dueAt: at("20:00", 1) }, NOW);
    const o = await getOutlook(db, await buildDayContext(db, NOW));
    expect(o.wontFit).toEqual([expect.objectContaining({ taskId: t.id, date: "2026-12-17", reason: "no room before its deadline (Thu 20:00)" })]);
    expect(tentativeDayFor(o, { key: t.id, title: t.title })).toBe("2026-12-18"); // still placed, after the deadline
  });

  it("respects per-weekday working hours: a day off rolls work on, a short day bounds it", async () => {
    // Thursday off, Friday 09:00–11:00 only.
    await updateProfile(db, { settings: { workHours: { TH: null, FR: { start: "09:00", end: "11:00" } } } });
    const t = await createTask(db, { title: "Write spec", estMin: 60, scheduledFor: "2026-12-17" }, NOW);
    const big = await createTask(db, { title: "Deep refactor", estMin: 180, scheduledFor: "2026-12-17" }, NOW);
    const o = await getOutlook(db, await buildDayContext(db, NOW));
    expect(o.days[0]!.blocks.filter((b) => b.taskId)).toEqual([]); // Thursday: no work
    expect(tentativeDayFor(o, { key: t.id, title: t.title })).toBe("2026-12-18");
    for (const b of o.days[1]!.blocks.filter((b) => b.taskId)) {
      expect(b.start).toBeGreaterThanOrEqual(9 * 60);
      expect(b.end).toBeLessThanOrEqual(11 * 60);
    }
    expect(tentativeDayFor(o, { key: big.id, title: big.title })).not.toBe("2026-12-18"); // 3 h can't fit in Friday's 2 h
  });
});

describe("deadline risk", () => {
  it("classifies from remaining work (estimate × pace − focus logged) vs free time before the deadline", async () => {
    // Meetings until noon; lunch 12:30–13:15 (default).
    await upsertCalendarEvents(db, [event("am", at("09:00"), at("12:00"))]);
    const deck = await createTask(db, { title: "Board deck", estMin: 240, dueAt: at("13:00") }, NOW);
    const proposal = await createTask(db, { title: "Proposal", estMin: 180, dueAt: at("16:30") }, NOW);
    const later = await createTask(db, { title: "Tax filing", estMin: 60, dueAt: at("12:00", 3) }, NOW);
    await createTask(db, { title: "Overdue thing", estMin: 30, dueAt: at("08:00") }, NOW); // due_soon's job, not risk's
    const risks = await deadlineRisks(db, await buildDayContext(db, NOW));
    const by = Object.fromEntries(risks.map((r) => [r.taskId, r]));
    expect(risks).toHaveLength(3);
    expect(by[deck.id]).toMatchObject({ status: "wont_fit", remainingMin: 240, freeBeforeMin: 20 });
    // 12:10–12:30 (10 min kept free after the meeting) + 13:15–16:30 = 215 free; 180 needed → thin.
    expect(by[proposal.id]).toMatchObject({ status: "at_risk", remainingMin: 180, freeBeforeMin: 215 });
    expect(by[later.id]!.status).toBe("on_track");
    expect(riskSummary(by[deck.id]!, "Asia/Kolkata")).toBe(`"Board deck" won't fit before its deadline Wed 16 Dec 13:00: about 4 h of work left, 20 min free before then`);

    // An hour of focus already on the proposal: 120 left → on track.
    await db.insert(modes).values({ kind: "focus", taskId: proposal.id, startedAt: at("07:45"), endedAt: at("08:45") });
    const after = await deadlineRisks(db, await buildDayContext(db, NOW));
    expect(after.find((r) => r.taskId === proposal.id)).toMatchObject({ remainingMin: 120, focusedMin: 60 });
  });

  it("detector: material evidence only, re-notifies only when status or due changes", async () => {
    await upsertCalendarEvents(db, [event("am", at("09:00"), at("12:00"))]);
    const deck = await createTask(db, { title: "Board deck", estMin: 240, dueAt: at("13:00") }, NOW);
    const ctx = await buildDayContext(db, NOW);
    const risk = (await detectMatters(db, ctx)).filter((c) => c.type === "deadline_risk");
    expect(risk).toHaveLength(1);
    expect(risk[0]).toMatchObject({ key: `deadline_risk:${deck.id}`, taskId: deck.id, impact: "high", evidence: { task: deck.id, status: "wont_fit", due: deck.dueAt } });
    expect((await upsertMatter(db, risk[0]!, NOW)).status).toBe("new");
    // Next tick, a few minutes later: same evidence (the summary's numbers may drift), no re-notify.
    const next = (await detectMatters(db, await buildDayContext(db, at("09:10")))).find((c) => c.type === "deadline_risk")!;
    expect((await upsertMatter(db, next, at("09:10"))).status).toBe("unchanged");
    // Deadline moved to 18:00: now merely at risk, a material change.
    await updateTask(db, deck.id, { dueAt: at("18:00") }, at("09:15"));
    const moved = (await detectMatters(db, await buildDayContext(db, at("09:15")))).find((c) => c.type === "deadline_risk")!;
    expect(moved.evidence.status).toBe("at_risk");
    expect((await upsertMatter(db, moved, at("09:15"))).status).toBe("changed");
    // Plenty of time: no candidate at all (resolveMissing closes the matter).
    await updateTask(db, deck.id, { dueAt: at("18:00", 2) }, at("09:20"));
    expect((await detectMatters(db, await buildDayContext(db, at("09:20")))).some((c) => c.type === "deadline_risk")).toBe(false);
  });

  it("Plan it: today when the packing starts it today, else plans it for the day it starts", async () => {
    const soon = await createTask(db, { title: "Board deck", estMin: 120, dueAt: at("17:00") }, NOW);
    const r = await planTaskSoon(db, await buildDayContext(db, NOW), soon.id);
    expect(r.where).toBe("today");
    const ctx = await buildDayContext(db, NOW);
    expect(ctx.plan?.priorities.some((p) => p.taskId === soon.id)).toBe(true);
    expect(ctx.plan?.schedule?.blocks.some((b) => b.taskId === soon.id)).toBe(true);
    // Today is fully booked: a task due Friday gets planned for Thursday instead.
    await upsertCalendarEvents(db, [event("wed", at("09:00"), at("23:00"))]);
    const fri = await createTask(db, { title: "Essay", estMin: 60, dueAt: at("17:00", 2) }, NOW);
    expect(await planTaskSoon(db, await buildDayContext(db, NOW), fri.id)).toEqual({ where: "later", date: "2026-12-17" });
  });
});

describe("due_soon", () => {
  it("doesn't nudge a task that has a pending reminder linked to it", async () => {
    const t = await createTask(db, { title: "Call the bank", priority: 2, estMin: 15, dueAt: at("12:00") }, NOW);
    const dueSoon = async () => (await detectMatters(db, await buildDayContext(db, NOW))).filter((c) => c.type === "due_soon").map((c) => c.taskId);
    expect(await dueSoon()).toEqual([t.id]);
    await createReminder(db, { text: "Call the bank", fireAt: at("11:00"), taskId: t.id }, NOW);
    expect(await dueSoon()).toEqual([]);
  });
});
