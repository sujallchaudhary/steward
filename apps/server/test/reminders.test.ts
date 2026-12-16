import { type ReminderPromptResult, missedRemindersNote } from "@steward/brain";
import { type DB, claimDue, createReminder, createTask, listReminders, listTasks, reminders, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pino from "pino";
import { handleButton } from "../src/buttons.ts";
import { RuntimeConfig } from "../src/config.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { type ReminderJobDeps, runReminders } from "../src/reminders.ts";

let db: DB;
let close: () => Promise<void>;
const TZ = "Asia/Kolkata";
const NOW = new Date("2026-12-17T06:30:00Z"); // 12:00 IST
const at = (min: number) => new Date(NOW.getTime() + min * 60_000);
const silentLog = { info: () => {}, warn: () => {} } as unknown as ReminderJobDeps["log"];

type Sent = { text: string; data: string[] };
function deps(extra: Partial<ReminderJobDeps> = {}): ReminderJobDeps & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    db,
    log: silentLog,
    notifier: { send: async (text, buttons) => (sent.push({ text, data: buttons?.flat().map((b) => b.data) ?? [] }), 1) },
    sent,
    ...extra,
  };
}
const press = (data: string, when: Date) => handleButton({ db, tz: async () => TZ }, data, when);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  // Quiet hours over the fire time and a tiny nudge budget: reminders ignore both.
  await updateProfile(db, { timezone: TZ, settings: { quietHours: { start: "16:00", end: "23:00" }, nudgeBudget: 0 } });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(reminders);
});

describe("reminders job", () => {
  it("fires once, at the right minute, with snooze buttons, even in quiet hours", async () => {
    const r = await createReminder(db, { text: "Call Mum", when: "2026-12-17T17:00" }, NOW);
    const d = deps();
    expect((await runReminders(d, new Date(r.fireAt.getTime() - 60_000))).sent).toBe(0);
    expect((await runReminders(d, r.fireAt)).sent).toBe(1);
    expect((await runReminders(d, new Date(r.fireAt.getTime() + 60_000))).sent).toBe(0);
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0]!.text).toBe("⏰ Call Mum");
    const ref = r.id.slice(0, 8);
    expect(d.sent[0]!.data).toEqual([`rm:${ref}:done`, `rm:${ref}:10`, `rm:${ref}:60`, `rm:${ref}:tom`]);
    const [row] = await db.select().from(reminders).where(eq(reminders.id, r.id));
    expect(row).toMatchObject({ status: "sent", attempts: 1, deliveredAt: r.fireAt });
  });

  it("never double-sends across overlapping runs", async () => {
    for (let i = 0; i < 4; i++) await createReminder(db, { text: `r${i}`, inMinutes: 1 }, NOW);
    const d = deps();
    await Promise.all([runReminders(d, at(1)), runReminders(d, at(1)), runReminders(d, at(1))]);
    expect(d.sent.map((s) => s.text).sort()).toEqual(["⏰ r0", "⏰ r1", "⏰ r2", "⏰ r3"]);
  });

  it("catches up after downtime: late within 2 h, missed after, and the morning brief says so", async () => {
    await createReminder(db, { text: "Stretch", inMinutes: 30 }, NOW);
    await createReminder(db, { text: "Pay rent", inMinutes: 5 }, NOW);
    const d = deps();
    const back = at(5 + 125); // Pay rent 125 min late, Stretch 100 min late
    const report = await runReminders(d, back);
    expect(report).toMatchObject({ sent: 1, missed: 1 });
    expect(d.sent[0]!.text).toBe("⏰ Stretch (late, was due 12:30)");
    const note = await missedRemindersNote({ db }, at(18 * 60), TZ);
    expect(note).toContain("Pay rent");
    expect(note).not.toContain("Stretch");
  });

  it("never re-sends a claim whose outcome is unknown (crash mid-send)", async () => {
    await createReminder(db, { text: "Mid-send", inMinutes: 1 }, NOW);
    await claimDue(db, at(1)); // claimed, then the process died before marking it delivered
    const d = deps();
    expect((await runReminders(d, at(2))).sent).toBe(0);
    expect((await runReminders(d, at(15))).unknown).toBe(1);
    expect((await runReminders(d, at(16))).unknown).toBe(0); // logged once
    expect(d.sent).toHaveLength(0);
    const [row] = await listReminders(db);
    expect(row).toMatchObject({ status: "sent", deliveredAt: null });
    expect(row!.lastError).toMatch(/outcome unknown/);
  });

  it("doesn't retry a send that failed ambiguously", async () => {
    await createReminder(db, { text: "Crashy", inMinutes: 1 }, NOW);
    const crashing = deps({
      notifier: {
        send: async () => {
          throw Object.assign(new Error("socket hang up"), {});
        },
      },
    });
    await runReminders(crashing, at(1));
    const d = deps();
    await runReminders(d, at(2));
    await runReminders(d, at(30));
    expect(d.sent).toHaveLength(0);
    const [row] = await listReminders(db);
    expect(row).toMatchObject({ status: "missed", lastError: "socket hang up" });
  });

  it("retries when Telegram says it didn't deliver", async () => {
    await createReminder(db, { text: "Retry me", inMinutes: 1 }, NOW);
    let calls = 0;
    const flaky = deps({
      notifier: {
        send: async () => {
          if (++calls === 1) throw Object.assign(new Error("Too Many Requests"), { error_code: 429 });
          return 1;
        },
      },
    });
    expect((await runReminders(flaky, at(1))).failed).toBe(1);
    expect((await runReminders(flaky, at(2))).sent).toBe(1);
    const [row] = await listReminders(db);
    expect(row).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("recurring reminders advance after each delivery", async () => {
    const r = await createReminder(db, { text: "Standup", when: "2026-12-18T09:30", recurrence: "weekdays" }, NOW);
    const d = deps();
    await runReminders(d, r.fireAt); // Fri
    const [next] = await listReminders(db, { statuses: ["pending"] });
    expect(next!.fireAt.toISOString()).toBe("2026-12-21T04:00:00.000Z"); // Mon 09:30 IST
    await runReminders(d, next!.fireAt);
    expect(d.sent).toHaveLength(2);
    const [after] = await listReminders(db, { statuses: ["pending"] });
    expect(after!.fireAt.toISOString()).toBe("2026-12-22T04:00:00.000Z");
  });
});

describe("reminder buttons", () => {
  it("+10 min, +1 h and Tomorrow snooze; Done closes it and its task", async () => {
    const t = await createTask(db, { title: "Send slides" }, NOW);
    const r = await createReminder(db, { text: "Send slides", when: "2026-12-17T17:00", taskId: t.id }, NOW);
    const d = deps();
    await runReminders(d, r.fireAt);
    const ref = r.id.slice(0, 8);

    expect((await press(`rm:${ref}:10`, r.fireAt)).toast).toBe("⏰ I'll remind you again at 17:10");
    expect((await press(`rm:${ref}:10`, r.fireAt)).toast).toMatch(/already/); // a second tap doesn't stack copies
    await runReminders(d, new Date(r.fireAt.getTime() + 10 * 60_000));
    expect(d.sent.map((s) => s.text)).toEqual(["⏰ Send slides", "⏰ Send slides"]);

    const copy = d.sent[1]!.data[0]!.split(":")[1]!;
    expect((await press(`rm:${copy}:60`, at(310))).toast).toBe("⏰ I'll remind you again at 18:10");
    await runReminders(d, at(370));
    const third = d.sent[2]!.data[0]!.split(":")[1]!;
    // Tomorrow = the same time this message was due (18:10), on the next day.
    expect((await press(`rm:${third}:tom`, at(371))).toast).toBe("⏰ Tomorrow at 18:10");
    const [tomorrow] = await listReminders(db, { statuses: ["pending"] });
    expect(tomorrow!.fireAt.toISOString()).toBe("2026-12-18T12:40:00.000Z");

    await runReminders(d, tomorrow!.fireAt);
    const fourth = d.sent[3]!.data[0]!.split(":")[1]!;
    expect((await press(`rm:${fourth}:done`, tomorrow!.fireAt)).toast).toContain("task completed");
    expect((await listTasks(db, { statuses: ["done"] })).map((x) => x.id)).toContain(t.id);
    expect(await listReminders(db, { statuses: ["pending"] })).toHaveLength(0);
  });
});

describe("prompt reminders", () => {
  it("sends the answer, stays silent when there's nothing to report, falls back to the instruction", async () => {
    const answers: ReminderPromptResult[] = [{ report: true, text: "Due today: • Send slides" }, { report: false }];
    const d = deps({ prompt: async () => answers.shift() ?? { skipped: "today's background allowance is spent" } });
    const r = await createReminder(db, { text: "Tell me what's due", when: "2026-12-17T13:00", recurrence: "daily", kind: "prompt" }, NOW);
    await runReminders(d, r.fireAt);
    expect(d.sent.map((s) => s.text)).toEqual(["⏰ Due today: • Send slides"]);

    const day2 = new Date(r.fireAt.getTime() + 86_400_000);
    expect((await runReminders(d, day2)).silent).toBe(1);
    expect(d.sent).toHaveLength(1);

    await runReminders(d, new Date(day2.getTime() + 86_400_000));
    expect(d.sent[1]!.text).toContain("Tell me what's due");
    expect(d.sent[1]!.text).toContain("background allowance");
  });

  it("skips an occurrence while the previous run is still going", async () => {
    let release!: () => void;
    let started!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const running = new Promise<void>((r) => (started = r));
    const d = deps({ prompt: async () => (started(), await slow, { report: true, text: "done" }) });
    const r = await createReminder(db, { text: "Summarise", when: "2026-12-17T13:00", recurrence: "daily", kind: "prompt" }, NOW);
    const first = runReminders(d, r.fireAt);
    // Another occurrence of the same reminder (here a snoozed copy) comes due while the first run is still in flight.
    await db.insert(reminders).values({ text: "Summarise", fireAt: new Date(r.fireAt.getTime() + 5 * 60_000), seriesId: r.id, kind: "prompt" });
    await runReminders(d, new Date(r.fireAt.getTime() + 5 * 60_000));
    release();
    await first;
    expect(d.sent.map((s) => s.text)).toEqual(["⏰ done"]);
    const rows = await db.select().from(reminders).where(eq(reminders.lastError, "skipped: the previous run of this reminder was still in progress"));
    expect(rows).toHaveLength(1);
  });
});

describe("reminders API", () => {
  it("lists upcoming and recent reminders, and cancels", async () => {
    const SECRET = "s".repeat(40);
    const store = new IntegrationStore(db, SECRET);
    const app = createHttpApp({
      db,
      env: { APP_SECRET: SECRET, PUBLIC_URL: "https://steward.example.com" },
      config: await RuntimeConfig.load(store, {}),
      store,
      google: { clientId: "", clientSecret: "", publicUrl: "https://steward.example.com" },
      log: pino({ level: "silent" }),
      chat: async (t) => t,
      now: () => NOW,
    });
    const link = (await createLoginLink(db, "https://steward.example.com", NOW)).replace("https://steward.example.com", "");
    const cookie = ((await app.request(link)).headers.get("set-cookie") ?? "").split(";")[0]!;

    const r = await createReminder(db, { text: "Call Mum", when: "2026-12-17T17:00" }, NOW);
    const list = (await (await app.request("/api/reminders", { headers: { cookie } })).json()) as { upcoming: Array<{ id: string }>; recent: unknown[] };
    expect(list.upcoming.map((x) => x.id)).toEqual([r.id]);

    const res = await app.request(`/api/reminders/${r.id.slice(0, 8)}/cancel`, { method: "POST", headers: { cookie } });
    expect(res.status).toBe(200);
    const again = await app.request(`/api/reminders/${r.id}/cancel`, { method: "POST", headers: { cookie } });
    expect(again.status).toBe(409);
    const after = (await (await app.request("/api/reminders", { headers: { cookie } })).json()) as { upcoming: unknown[]; recent: Array<{ status: string }> };
    expect(after.upcoming).toHaveLength(0);
    expect(after.recent.map((x) => x.status)).toEqual(["cancelled"]);
  });
});
