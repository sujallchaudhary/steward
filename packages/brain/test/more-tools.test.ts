import { type DB, addHabit, appendMessage, currentMemories, habitsForDay, listHabits, listReminders, remember, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOT_FOR_MCP, READ_ONLY_TOOLS, buildTools } from "../src/index.ts";
import type { OpsContext } from "../src/tools-ops.ts";

let db: DB;
let close: () => Promise<void>;
const now = new Date("2026-12-17T06:30:00Z"); // Thu 17 Dec, 12:00 IST
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

const run = (name: string, input: unknown, ops?: OpsContext) =>
  (buildTools({ db, now: () => now, ...(ops && { ops }) }).find((t) => t.name === name) as unknown as { run: (i: unknown) => Promise<string> }).run(input);

describe("classification", () => {
  it("keeps memory edits, reminder moves and model switches off MCP; habit_today is a normal write", () => {
    const names = buildTools({ db, now: () => now }).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["habit_today", "move_reminder", "edit_memory", "set_chat_model"]));
    for (const n of ["edit_memory", "move_reminder", "set_chat_model"]) expect(NOT_FOR_MCP.has(n)).toBe(true);
    for (const n of ["habit_today", "move_reminder", "edit_memory", "set_chat_model"]) expect(READ_ONLY_TOOLS.has(n)).toBe(false);
    expect(NOT_FOR_MCP.has("habit_today")).toBe(false);
  });
});

describe("habit_today", () => {
  it("takes a habit off today's timetable (done or skipped) and puts it back on undo; other days are untouched", async () => {
    const h = await addHabit(db, { title: "Run", days: "daily", minMin: 30, maxMin: 30 }, now);
    const waking = { wake: 7 * 60, sleep: 23 * 60 };
    const today = async () => habitsForDay(await listHabits(db), "2026-12-17", waking).map((x) => x.title);
    expect(await today()).toEqual(["Run"]);

    expect(await run("habit_today", { id: h.id.slice(0, 8), as: "done" })).toMatch(/^Marked "Run" done for today\./);
    expect(await today()).toEqual([]);
    expect(habitsForDay(await listHabits(db), "2026-12-18", waking).map((x) => x.title)).toEqual(["Run"]); // tomorrow as usual

    expect(await run("habit_today", { id: h.id, as: "undo" })).toMatch(/"Run" is back on today's timetable/);
    expect(await today()).toEqual(["Run"]);
    await expect(run("habit_today", { id: h.id, as: "undo" })).rejects.toThrow(/wasn't marked/);

    expect(await run("habit_today", { id: h.id, as: "skipped" })).toMatch(/^Skipping "Run" today\./);
    expect(await today()).toEqual([]);
  });
});

describe("move_reminder", () => {
  it("moves a one-off", async () => {
    await run("set_reminder", { text: "Call Mum", when: "17:00" });
    const id = (await listReminders(db, { statuses: ["pending"] })).find((r) => r.text === "Call Mum")!.id;
    expect(await run("move_reminder", { id: id.slice(0, 8), when: "18:00" })).toMatch(/^Moved: [0-9a-f]{8} · Thu 17 Dec 18:00 · Call Mum$/);
    const r = (await listReminders(db, { statuses: ["pending"] })).find((x) => x.text === "Call Mum")!;
    expect(r.fireAt.toISOString()).toBe("2026-12-17T12:30:00.000Z");
  });

  it("moves only this occurrence of a repeating reminder by default; the series keeps its time", async () => {
    await run("set_reminder", { text: "Stand-up notes", when: "17:00", recurrence: "daily" });
    const id = (await listReminders(db, { statuses: ["pending"] })).find((r) => r.text === "Stand-up notes")!.id;
    const out = await run("move_reminder", { id, when: "18:30" });
    expect(out).toContain("Thu 17 Dec 18:30 · Stand-up notes");
    expect(out).toContain("the series carries on Fri 18 Dec 17:00");
    const pending = (await listReminders(db, { statuses: ["pending"] })).filter((r) => r.text === "Stand-up notes");
    expect(pending.map((r) => [r.fireAt.toISOString(), r.recurrence])).toEqual(
      expect.arrayContaining([
        ["2026-12-17T13:00:00.000Z", null], // the one-off copy at 18:30
        ["2026-12-18T11:30:00.000Z", "daily"], // tomorrow 17:00, series unchanged
      ]),
    );
    expect(pending).toHaveLength(2);
  });

  it("moves the whole series when asked", async () => {
    await run("set_reminder", { text: "Water plants", when: "19:00", recurrence: "daily" });
    const id = (await listReminders(db, { statuses: ["pending"] })).find((r) => r.text === "Water plants")!.id;
    await run("move_reminder", { id, when: "20:00", whole_series: true });
    const pending = (await listReminders(db, { statuses: ["pending"] })).filter((r) => r.text === "Water plants");
    expect(pending.map((r) => [r.fireAt.toISOString(), r.recurrence])).toEqual([["2026-12-17T14:30:00.000Z", "daily"]]);
  });

  it("rejects past times", async () => {
    const id = (await listReminders(db, { statuses: ["pending"] }))[0]!.id;
    await expect(run("move_reminder", { id, when: "2026-12-17T10:00" })).rejects.toThrow(/already passed|future/);
  });
});

describe("edit_memory", () => {
  it("changes the end date in place, on the user's own words only", async () => {
    const m = (await remember(db, { text: "AI credits expire soon", kind: "plan", source: "stated", quote: "my credits are expiring" }, now)).memory;
    await expect(run("edit_memory", { id: m.id, until: "2026-12-19T17:30", source_quote: "valid till the 19th 5:30" })).rejects.toThrow(/verbatim quote/);

    await appendMessage(db, "user", "my credits are valid till the 19th 5:30 pm", undefined, now);
    const out = await run("edit_memory", { id: m.id.slice(0, 8), until: "2026-12-19T17:30", source_quote: "valid till the 19th 5:30" });
    expect(out).toContain("until Sat 19 Dec 17:30");
    const cur = (await currentMemories(db, now)).find((x) => x.id === m.id)!;
    expect(cur.expiresAt!.toISOString()).toBe("2026-12-19T12:00:00.000Z");
    expect(cur.text).toBe("AI credits expire soon");

    await appendMessage(db, "user", "actually they never expire, it's permanent", undefined, now);
    expect(await run("edit_memory", { id: m.id, until: "none", source_quote: "it's permanent" })).toContain("no end date");
  });

  it("rewording supersedes the old memory and keeps it in the archive", async () => {
    const m = (await remember(db, { text: "Lives in Pune", kind: "fact", source: "stated", quote: "I live in Pune" }, now)).memory;
    await appendMessage(db, "user", "small fix: I live in Bengaluru now, not Pune", undefined, now);
    const out = await run("edit_memory", { id: m.id, text: "Lives in Bengaluru", source_quote: "I live in Bengaluru now" });
    expect(out).toMatch(/Updated: [0-9a-f]{8} "Lives in Bengaluru" replaces "Lives in Pune"/);
    const texts = (await currentMemories(db, now)).map((x) => x.text);
    expect(texts).toContain("Lives in Bengaluru");
    expect(texts).not.toContain("Lives in Pune");
  });
});

describe("set_chat_model", () => {
  const make = (state: { model: string; locked?: boolean; applies?: boolean }) => {
    const calls: string[] = [];
    const ops: OpsContext = {
      chatModel: () => ({ model: state.model, locked: !!state.locked, applies: state.applies ?? true, provider: state.applies === false ? "openai" : "anthropic" }),
      setChatModel: async (m) => {
        calls.push(m);
        state.model = m;
        return m;
      },
    };
    return { ops, calls };
  };

  it("reports the current model without a quote", async () => {
    const { ops } = make({ model: "claude-opus-5-5" });
    expect(await run("set_chat_model", {}, ops)).toMatch(/^Chat model: Best · Opus 5.5\. Options: /);
  });

  it("switches by tier name only on the user's own words", async () => {
    const { ops, calls } = make({ model: "claude-opus-5-5" });
    await expect(run("set_chat_model", { model: "balanced", user_quote: "use the cheaper model" }, ops)).rejects.toThrow(/user_quote/);
    await appendMessage(db, "user", "please use the balanced model this week", undefined, now);
    expect(await run("set_chat_model", { model: "balanced", user_quote: "use the balanced model" }, ops)).toBe(
      "Chat model is now Balanced · Sonnet 5.5 (was Best · Opus 5.5), from the next message.",
    );
    expect(calls).toEqual(["claude-sonnet-5-5"]);
  });

  it("refuses when the env var locks it or the provider isn't Claude", async () => {
    await appendMessage(db, "user", "switch to economy", undefined, now);
    await expect(run("set_chat_model", { model: "economy", user_quote: "switch to economy" }, make({ model: "claude-opus-5-5", locked: true }).ops)).rejects.toThrow(/STEWARD_CHAT_MODEL/);
    await expect(run("set_chat_model", { model: "economy", user_quote: "switch to economy" }, make({ model: "x", applies: false }).ops)).rejects.toThrow(/only to Claude providers/);
  });
});
