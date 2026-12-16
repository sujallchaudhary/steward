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
});
