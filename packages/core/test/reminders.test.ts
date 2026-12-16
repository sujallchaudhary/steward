import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  type DB,
  cancelReminder,
  claimDue,
  createReminder,
  createTask,
  expireOverdue,
  flagUnknownOutcomes,
  formatLocal,
  listReminders,
  markDelivered,
  markFailed,
  missedRemindersSince,
  parseReminderTime,
  reminders,
  snoozeReminder,
  tomorrowSameTime,
  updateProfile,
} from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const TZ = "Asia/Kolkata";
const NOW = new Date("2026-12-17T06:30:00Z"); // Thu 17 Dec, 12:00 IST
const at = (min: number) => new Date(NOW.getTime() + min * 60_000);
const local = (d: Date) => formatLocal(d, TZ);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: TZ });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(reminders);
});

describe("reminder times", () => {
  it("reads local times in the profile timezone", () => {
    expect(parseReminderTime({ when: "2026-12-17T17:00" }, NOW, TZ).toISOString()).toBe("2026-12-17T11:30:00.000Z");
    expect(parseReminderTime({ when: "2026-12-17 17:00" }, NOW, TZ).toISOString()).toBe("2026-12-17T11:30:00.000Z");
    expect(parseReminderTime({ when: "2026-12-17T17:00:00+00:00" }, NOW, TZ).toISOString()).toBe("2026-12-17T17:00:00.000Z");
    // A bare clock time is the next time it comes round.
    expect(local(parseReminderTime({ when: "17:00" }, NOW, TZ))).toBe("Thu 17 Dec 2026, 17:00");
    expect(local(parseReminderTime({ when: "9:30" }, NOW, TZ))).toBe("Fri 18 Dec 2026, 09:30");
    expect(parseReminderTime({ inMinutes: 20 }, NOW, TZ).getTime()).toBe(at(20).getTime());
    expect(() => parseReminderTime({ when: "2026-12-18" }, NOW, TZ)).toThrow(/no time/);
    expect(() => parseReminderTime({ when: "25:00" }, NOW, TZ)).toThrow();
    expect(() => parseReminderTime({ when: "next tuesday" }, NOW, TZ)).toThrow();
  });

  it("rejects past times, empty text and bad recurrences", async () => {
    await expect(createReminder(db, { text: "x", when: "2026-12-17T11:59" }, NOW)).rejects.toThrow(/already passed/);
    await expect(createReminder(db, { text: "x", when: "2026-12-17T12:00" }, NOW)).rejects.toThrow(/already passed/);
    await expect(createReminder(db, { text: "  ", inMinutes: 5 }, NOW)).rejects.toThrow(/what to remind/);
    await expect(createReminder(db, { text: "x", inMinutes: 5, recurrence: "fortnightly" }, NOW)).rejects.toThrow(/Invalid recurrence/);
    await expect(createReminder(db, { text: "x", when: "2030-01-01T09:00" }, NOW)).rejects.toThrow(/too far/);
    expect(await listReminders(db)).toHaveLength(0);
  });

  it("starts a weekly rule on a matching day", async () => {
    // Sat 19 Dec 09:00 with "weekdays" → Mon 21 Dec 09:00.
    const r = await createReminder(db, { text: "Standup", when: "2026-12-19T09:00", recurrence: "weekdays" }, NOW);
    expect(local(r.fireAt)).toBe("Mon 21 Dec 2026, 09:00");
    expect(r.seriesId).toBe(r.id);
  });
});

describe("claiming due reminders", () => {
  it("claims a reminder once, at its minute, and records the ledger", async () => {
    const r = await createReminder(db, { text: "Call Mum", when: "2026-12-17T17:00" }, NOW);
    expect(await claimDue(db, new Date(r.fireAt.getTime() - 1_000))).toHaveLength(0);
    const [claimed] = await claimDue(db, r.fireAt);
    expect(claimed).toMatchObject({ id: r.id, status: "sent", attempts: 1, deliveredAt: null });
    expect(claimed!.claimedAt!.getTime()).toBe(r.fireAt.getTime());
    expect(await claimDue(db, new Date(r.fireAt.getTime() + 60_000))).toHaveLength(0);
    await markDelivered(db, r.id, r.fireAt);
    const [row] = await db.select().from(reminders).where(eq(reminders.id, r.id));
    expect(row!.deliveredAt).toEqual(r.fireAt);
  });

  it("never hands the same reminder to two overlapping claims", async () => {
    for (let i = 0; i < 5; i++) await createReminder(db, { text: `r${i}`, inMinutes: 1 + i }, NOW);
    const runs = await Promise.all([claimDue(db, at(10)), claimDue(db, at(10)), claimDue(db, at(10))]);
    const ids = runs.flat().map((r) => r.id);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
  });

  it("catches up within 2 hours; older ones are missed", async () => {
    const recent = await createReminder(db, { text: "recent", inMinutes: 10 }, NOW);
    const old = await createReminder(db, { text: "old", inMinutes: 5 }, NOW);
    const back = at(5 + 121); // old is 121 min late, recent 116 min
    const missed = await expireOverdue(db, back);
    expect(missed.map((r) => r.text)).toEqual(["old"]);
    expect((await claimDue(db, back)).map((r) => r.id)).toEqual([recent.id]);
    expect((await missedRemindersSince(db, at(0))).map((r) => r.id)).toEqual([old.id]);
  });

  it("schedules the next occurrence of a recurring reminder when claimed or missed", async () => {
    const r = await createReminder(db, { text: "Water plants", when: "2026-12-17T18:00", recurrence: "daily" }, NOW);
    await claimDue(db, r.fireAt);
    let pending = await listReminders(db, { statuses: ["pending"] });
    expect(pending.map((p) => local(p.fireAt))).toEqual(["Fri 18 Dec 2026, 18:00"]);
    expect(pending[0]!.seriesId).toBe(r.id);
    // A second claim pass doesn't add another.
    await claimDue(db, new Date(r.fireAt.getTime() + 60_000));
    expect(await listReminders(db, { statuses: ["pending"] })).toHaveLength(1);
    // Down for three days: the occurrence is missed and the series skips ahead to the next future one.
    const later = new Date("2026-12-21T06:30:00Z"); // Mon 21 Dec 12:00 IST
    await expireOverdue(db, later);
    pending = await listReminders(db, { statuses: ["pending"] });
    expect(pending.map((p) => local(p.fireAt))).toEqual(["Mon 21 Dec 2026, 18:00"]);
  });

  it("flags a claim that never got delivered and doesn't release it", async () => {
    const r = await createReminder(db, { text: "x", inMinutes: 1 }, NOW);
    await claimDue(db, at(1));
    expect(await flagUnknownOutcomes(db, at(5))).toHaveLength(0);
    const flagged = await flagUnknownOutcomes(db, at(20));
    expect(flagged.map((f) => f.id)).toEqual([r.id]);
    expect(await flagUnknownOutcomes(db, at(30))).toHaveLength(0); // logged once
    expect(await claimDue(db, at(30))).toHaveLength(0);
  });

  it("retries only definite failures, within the attempt limit", async () => {
    const r = await createReminder(db, { text: "x", inMinutes: 1 }, NOW);
    await claimDue(db, at(1));
    expect(await markFailed(db, r.id, "429", at(1), { retry: true })).toBe("pending");
    await claimDue(db, at(2));
    expect(await markFailed(db, r.id, "timeout", at(2))).toBe("missed");
    const [row] = await db.select().from(reminders).where(eq(reminders.id, r.id));
    expect(row).toMatchObject({ status: "missed", attempts: 2, lastError: "timeout" });
  });
});

describe("snooze and cancel", () => {
  it("moves a pending reminder, and copies a sent one without doubling the series", async () => {
    const one = await createReminder(db, { text: "one-off", inMinutes: 30 }, NOW);
    expect((await snoozeReminder(db, one.id, at(90), NOW)).fireAt).toEqual(at(90));

    const daily = await createReminder(db, { text: "daily", when: "2026-12-17T18:00", recurrence: "daily" }, NOW);
    await claimDue(db, daily.fireAt);
    const copy = await snoozeReminder(db, daily.id, new Date(daily.fireAt.getTime() + 10 * 60_000), daily.fireAt);
    expect(copy).toMatchObject({ recurrence: null, seriesId: daily.id, status: "pending" });
    await expect(snoozeReminder(db, daily.id, at(600), daily.fireAt)).rejects.toThrow(/already/);
    // Cancelling the snoozed copy leaves tomorrow's occurrence alone…
    await cancelReminder(db, copy.id);
    const pending = await listReminders(db, { statuses: ["pending"] });
    expect(pending.map((p) => p.text).sort()).toEqual(["daily", "one-off"]);
    // …cancelling the series stops it.
    const next = pending.find((p) => p.text === "daily")!;
    expect((await cancelReminder(db, next.id)).reminder.status).toBe("cancelled");
    await expect(cancelReminder(db, next.id)).rejects.toThrow(/already cancelled/);
  });

  it("'tomorrow' keeps the original local time", () => {
    const fired = new Date("2026-12-17T11:30:00Z"); // 17:00 IST
    expect(local(tomorrowSameTime(fired, new Date("2026-12-17T12:00:00Z"), TZ))).toBe("Fri 18 Dec 2026, 17:00");
  });

  it("links a task by short id", async () => {
    const t = await createTask(db, { title: "Send slides" }, NOW);
    const r = await createReminder(db, { text: "Send slides", inMinutes: 15, taskId: t.id.slice(0, 8) }, NOW);
    expect(r.taskId).toBe(t.id);
  });
});
