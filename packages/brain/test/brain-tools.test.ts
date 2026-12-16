import { type DB, appendMessage, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTools } from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
let now = new Date("2026-11-10T10:00:00Z");
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

const run = (name: string, input: unknown) => {
  const t = buildTools({ db, now: () => now }).find((x) => x.name === name) as unknown as { run: (i: unknown) => Promise<string> };
  return t.run(input);
};

describe("second brain tools", () => {
  it("saves an idea grounded in the user's words and recalls it a month later", async () => {
    await appendMessage(db, "user", "Random thought: an AI tutor that teaches kids maths through stories. I decided to start with Hindi because my nephew speaks it.", undefined, now);
    await expect(run("save_note", { kind: "idea", title: "x", source_quote: "something I never said" })).rejects.toThrow(/verbatim/);
    const saved = await run("save_note", {
      kind: "idea",
      title: "AI tutor teaching maths through stories",
      body: "Story-based maths for kids",
      tags: ["ai", "education"],
      source_quote: "an AI tutor that teaches kids maths through stories",
    });
    expect(saved).toMatch(/Saved idea/);
    await run("save_note", {
      kind: "decision",
      title: "AI tutor: start with Hindi",
      rationale: "My nephew speaks it, so there's an easy first tester",
      tags: ["ai"],
      source_quote: "I decided to start with Hindi",
    });

    now = new Date("2026-12-16T10:00:00Z"); // a month later
    const recalled = await run("recall", { query: "AI tutor", from: "2026-11-01", to: "2026-11-30" });
    expect(recalled).toContain("AI tutor teaching maths through stories");
    expect(recalled).toContain("why: My nephew speaks it");
    expect(recalled).toMatch(/chat #\d+ \(user\)/); // the original conversation too, with an id to open it
    expect(await run("recall", { query: "tutor", kinds: ["decision"] })).not.toContain("• idea");
  });
});

describe("propose_focus_blocks", () => {
  it("creates an approval request and writes nothing until approved", async () => {
    const { listApprovals, upsertCalendarEvents } = await import("@steward/core");
    now = new Date("2026-12-17T03:30:00Z"); // 09:00 IST
    await upsertCalendarEvents(db, [{ id: "p:sync", calendarId: "primary", summary: "Sync", start: new Date("2026-12-17T05:30:00Z"), end: new Date("2026-12-17T06:00:00Z") }]);
    const requested: string[] = [];
    const tools = buildTools({ db, now: () => now, requestApproval: async (id) => void requested.push(id) });
    const t = tools.find((x) => x.name === "propose_focus_blocks") as unknown as { run: (i: unknown) => Promise<string> };
    await expect(t.run({ blocks: [{ title: "Deep work", start: "2026-12-17T11:00", end: "2026-12-17T12:00" }] })).rejects.toThrow(/overlaps/);
    const out = await t.run({ blocks: [{ title: "Deep work", start: "2026-12-17T09:30", end: "2026-12-17T10:30" }] });
    expect(out).toMatch(/Approval requested/);
    expect(requested).toHaveLength(1);
    const [pending] = await listApprovals(db, ["pending"]);
    expect(pending?.payload).toMatchObject({ blocks: [{ title: "Deep work" }] });
  });
});

describe("semantic recall", () => {
  it("adds 'related by meaning' results to recall, and find_related explains when it's off", async () => {
    const semantic = {
      search: async () => [{ kind: "note", refId: "00000000-0000-0000-0000-000000000000", similarity: 0.82, title: "idea: Teach kids arithmetic with stories", text: "", createdAt: new Date("2026-11-20T10:00:00Z") }],
      relatedToNote: async () => [],
    };
    const withSem = buildTools({ db, now: () => now, semantic });
    const recall = withSem.find((t) => t.name === "recall") as unknown as { run: (i: unknown) => Promise<string> };
    expect(await recall.run({ query: "lessons for children" })).toContain("related by meaning (82%)");

    const without = buildTools({ db, now: () => now }).find((t) => t.name === "find_related") as unknown as { run: (i: unknown) => Promise<string> };
    await expect(without.run({ text: "x" })).rejects.toThrow(/Semantic memory is off/);
  });
});

describe("scheduling tools", () => {
  it("replan_day returns a timetable, and reshuffle_day rebuilds it from now", async () => {
    const { createTask } = await import("@steward/core");
    const t = await createTask(db, { title: "Draft the board update", estMin: 45, energy: "high" }, now);
    const out = await run("replan_day", { priorities: [{ task_id: t.id.slice(0, 8), title: t.title }] });
    expect(out).toMatch(/Timetable:\n\d\d:\d\d–\d\d:\d\d Draft the board update/);
    const again = await run("reshuffle_day", { reason: "meeting ran over" });
    expect(again).toMatch(/Draft the board update/);
  });

  it("pin_block reads chat times ('6' is the evening), moves on re-pin, warns on calendar overlap; unpin_block releases", async () => {
    const { upsertCalendarEvents } = await import("@steward/core");
    now = new Date("2026-12-18T04:30:00Z"); // Fri 10:00 IST
    await upsertCalendarEvents(db, [{ id: "p:dinner", calendarId: "primary", summary: "Dinner", start: new Date("2026-12-18T13:30:00Z"), end: new Date("2026-12-18T14:30:00Z") }]); // 19:00–20:00
    const gym = await run("pin_block", { title: "Gym", time: "6" });
    expect(gym).toMatch(/^Pinned "Gym" 18:00–19:00\./);
    expect(gym).toContain("18:00–19:00 Gym (pinned)");
    const moved = await run("pin_block", { title: "gym", time: "6:30pm", minutes: 45 });
    expect(moved).toMatch(/Pinned "gym" 18:30–19:15 \(moved from 18:00\)/);
    expect(moved).toContain('Warning: "gym" (18:30–19:15) overlaps a calendar event (19:00–20:00)');
    const free = await run("pin_block", { time: "4–5pm", keep_free: true });
    expect(free).toMatch(/^Pinned free time 16:00–17:00\./);
    expect(free).toContain("16:00–17:00 Keep free (pinned)");
    await expect(run("pin_block", { title: "Gym", time: "whenever" })).rejects.toThrow(/Couldn't read "whenever"/);
    const un = await run("unpin_block", { title: "Gym" });
    expect(un).toMatch(/^Unpinned "gym"/);
    expect(un).not.toContain("gym (pinned)");
    expect(un).toContain("Keep free (pinned)");
  });
});

describe("schedule_outlook", () => {
  it("shows the tentative week and deadline risk in code-built words (read-only tool)", async () => {
    const { createTask } = await import("@steward/core");
    const { READ_ONLY_TOOLS } = await import("../src/index.ts");
    expect(READ_ONLY_TOOLS.has("schedule_outlook")).toBe(true);
    now = new Date("2026-12-21T03:30:00Z"); // Mon 09:00 IST
    await createTask(db, { title: "Grant report", estMin: 60, dueAt: new Date("2026-12-23T12:30:00Z") }, now); // Wed 18:00
    const out = await run("schedule_outlook", {});
    expect(out).toMatch(/^Today: no plan yet\./);
    expect(out).toMatch(/Tue 2026-12-22 \(tentative\): \d\d:\d\d–\d\d:\d\d Grant report/);
    expect(out.split("\n").filter((l) => l.includes("(tentative)"))).toHaveLength(6);
    expect(out).toContain("Later days are tentative");
  });
});

describe("quiz in conversation", () => {
  it("asks without revealing, then checks and grades the card", async () => {
    const { addLearningItem, updateLearningItem } = await import("@steward/core");
    const { item } = await addLearningItem(db, { title: "Spacing effect paper", type: "paper" }, now);
    await updateLearningItem(db, item.id, { status: "done", takeaway: "Spread-out practice beats cramming." }, now);
    now = new Date(now.getTime() + 2 * 86_400_000); // the first review is due a day later
    const q = await run("quiz_next", {});
    expect(q).toMatch(/takeaway from “Spacing effect paper”/);
    expect(q).not.toMatch(/cramming/);
    const id = q.match(/Card ([0-9a-f]{8})/)![1]!;
    expect(await run("quiz_check", { card_id: id })).toMatch(/beats cramming/);
    expect(await run("quiz_grade", { card_id: id, rating: "good" })).toMatch(/Next review in/);
    expect(await run("quiz_next", { skip: [id] })).toMatch(/No cards are due|Card /);
  });
});


describe("habit tools", () => {
  it("adds, lists, pauses and archives habits, and classifies them for MCP", async () => {
    const { READ_ONLY_TOOLS, NOT_FOR_MCP } = await import("../src/tools.ts");
    const added = await run("add_habit", { title: "Meditate", days: "weekdays", ideal_time: "07:00", min_minutes: 10, max_minutes: 20 });
    expect(added).toMatch(/^Added habit: [0-9a-f]{8} · Meditate · weekdays · ideal 07:00 · any time while awake · 10–20 min · medium energy\. It shows up in the timetable from the next plan\.$/);
    const id = added.match(/([0-9a-f]{8}) · Meditate/)![1]!;
    await expect(run("add_habit", { title: "x", ideal_time: "07:00", window_start: "08:00", window_end: "09:00" })).rejects.toThrow(/outside the window/);
    expect(await run("update_habit", { id, active: false })).toContain("· paused");
    expect(await run("list_habits", {})).toContain("Meditate");
    expect(await run("archive_habit", { id })).toMatch(/^Archived habit "Meditate"/);
    expect(await run("list_habits", {})).toBe("No habits yet.");
    expect(await run("list_habits", { include_archived: true })).toContain("· archived");
    expect(READ_ONLY_TOOLS.has("list_habits")).toBe(true);
    for (const n of ["add_habit", "update_habit", "archive_habit"]) expect(READ_ONLY_TOOLS.has(n) || NOT_FOR_MCP.has(n)).toBe(false);
  });
});
