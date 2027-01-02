import { type DB, createTask, listReminders, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOT_FOR_MCP, READ_ONLY_TOOLS, SYSTEM_PROMPT, buildTools } from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
const now = new Date("2026-12-17T06:30:00Z"); // Thu 17 Dec, 12:00 IST
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

const run = (name: string, input: unknown) =>
  (buildTools({ db, now: () => now }).find((t) => t.name === name) as unknown as { run: (i: unknown) => Promise<string> }).run(input);

describe("reminder tools", () => {
  it("are classified: list is read-only, set/cancel stay off MCP", () => {
    const names = buildTools({ db, now: () => now }).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["set_reminder", "list_reminders", "cancel_reminder"]));
    expect(READ_ONLY_TOOLS.has("list_reminders")).toBe(true);
    for (const n of ["set_reminder", "cancel_reminder"]) {
      expect(NOT_FOR_MCP.has(n)).toBe(true);
      expect(READ_ONLY_TOOLS.has(n)).toBe(false);
    }
    expect(SYSTEM_PROMPT).toContain("set_reminder");
  });

  it("sets a reminder at a local time in the user's timezone", async () => {
    const out = await run("set_reminder", { text: "Call Mum", when: "2026-12-17T17:00" });
    expect(out).toMatch(/^Reminder set: [0-9a-f]{8} · Thu 17 Dec 17:00 · Call Mum$/);
    const [r] = await listReminders(db, { statuses: ["pending"] });
    expect(r!.fireAt.toISOString()).toBe("2026-12-17T11:30:00.000Z");
  });

  it("handles relative minutes, recurrence and tasks; instructions at a time are schedules now", async () => {
    const t = await createTask(db, { title: "Send slides" }, now);
    expect(await run("set_reminder", { text: "Send slides", in_minutes: 20, task_id: t.id.slice(0, 8) })).toContain("Thu 17 Dec 12:20 · Send slides · task");
    // set_reminder no longer takes kind=prompt (create_schedule does that work); a stray kind is ignored.
    const out = await run("set_reminder", { text: "What's due today?", when: "09:00", recurrence: "weekdays", kind: "prompt" });
    expect(out).toContain("Fri 18 Dec 09:00 · What's due today? · repeats weekdays");
    expect(out).not.toContain("Steward answers it");
    const def = buildTools({ db, now: () => now }).find((x) => x.name === "set_reminder") as unknown as { input_schema: unknown; description: string };
    expect(JSON.stringify(def.input_schema)).not.toContain("prompt");
    expect(def.description).toContain("create_schedule");
  });

  it("rejects past times, missing or double times, and bad rules", async () => {
    await expect(run("set_reminder", { text: "x", when: "2026-12-17T11:00" })).rejects.toThrow(/already passed/);
    await expect(run("set_reminder", { text: "x" })).rejects.toThrow(/exactly one/);
    await expect(run("set_reminder", { text: "x", when: "17:00", in_minutes: 5 })).rejects.toThrow(/exactly one/);
    await expect(run("set_reminder", { text: "x", when: "2026-12-18" })).rejects.toThrow(/no time/);
    await expect(run("set_reminder", { text: "x", in_minutes: 5, recurrence: "hourly" })).rejects.toThrow(/Invalid recurrence/);
  });

  it("lists and cancels", async () => {
    const list = await run("list_reminders", {});
    expect(list).toContain("Upcoming:");
    const id = list.match(/• ([0-9a-f]{8}) · Thu 17 Dec 17:00 · Call Mum/)![1]!;
    expect(await run("cancel_reminder", { id })).toContain("Cancelled:");
    expect(await run("list_reminders", { include_recent: true })).toMatch(/Recent:\n• [0-9a-f]{8} · Thu 17 Dec 17:00 · Call Mum · cancelled/);
    await expect(run("cancel_reminder", { id })).rejects.toThrow(/already cancelled/);
  });
});
