import { type DB, createTask, detectMatters, buildDayContext, matters, tasks, updateProfile, upsertCalendarEvents, upsertMatter } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { buttonsFor } from "@steward/brain";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleButton } from "../src/buttons.ts";

let db: DB;
let close: () => Promise<void>;
const at = (hhmm: string, dayOffset = 0) => new Date(`2026-12-${16 + dayOffset}T${hhmm}:00+05:30`);
const NOW = at("09:00");
const deps = () => ({ db, tz: async () => "Asia/Kolkata" });

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata", settings: { wakeTime: "07:30", sleepTime: "23:30" } });
});
afterEach(() => close());

async function atRisk(title: string) {
  await upsertCalendarEvents(db, [{ id: "cal:am", calendarId: "cal", summary: "Busy", start: at("09:00"), end: at("12:00") }]);
  const t = await createTask(db, { title, estMin: 240, dueAt: at("13:00") }, NOW);
  const c = (await detectMatters(db, await buildDayContext(db, NOW))).find((x) => x.type === "deadline_risk")!;
  const { matter } = await upsertMatter(db, c, NOW);
  return { t, matter };
}

describe("deadline risk buttons (dl:)", () => {
  it("offers Plan it / Deadline +1 day / Drop on the task", async () => {
    const { t, matter } = await atRisk("Board deck");
    const ref = t.id.slice(0, 8);
    expect(buttonsFor(matter)[0]!.map((b) => b.data)).toEqual([`dl:${ref}:plan`, `dl:${ref}:move`, `dl:${ref}:drop`]);
  });

  it("moves the deadline a day and closes the matter", async () => {
    const { t, matter } = await atRisk("Board deck");
    const r = await handleButton(deps(), `dl:${t.id.slice(0, 8)}:move`, NOW);
    expect(r.toast).toBe("➡ Deadline moved to Thu 17 Dec 13:00 (tell me if you want a different date)");
    const [row] = await db.select().from(tasks).where(eq(tasks.id, t.id));
    expect(row!.dueAt).toEqual(at("13:00", 1));
    const [m] = await db.select().from(matters).where(eq(matters.id, matter.id));
    expect(m!.state).toBe("resolved");
  });

  it("drops the task, and plans one onto today's timetable", async () => {
    const { t } = await atRisk("Board deck");
    expect((await handleButton(deps(), `dl:${t.id.slice(0, 8)}:drop`, NOW)).toast).toBe("🗑 Dropped “Board deck”");
    const [row] = await db.select().from(tasks).where(eq(tasks.id, t.id));
    expect(row!.status).toBe("dropped");
    const other = await createTask(db, { title: "Invoice", estMin: 30, dueAt: at("16:00") }, NOW);
    expect((await handleButton(deps(), `dl:${other.id.slice(0, 8)}:plan`, NOW)).toast).toMatch(/^📅 On today's timetable: \d\d:\d\d–\d\d:\d\d$/);
  });
});
