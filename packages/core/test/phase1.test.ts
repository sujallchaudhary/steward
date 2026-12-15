import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DB,
  appendMessage,
  buildDayContext,
  completeTask,
  createGoal,
  createNote,
  createTask,
  freeOptions,
  latestPlan,
  savePlan,
  searchConversation,
  searchNotes,
  updateProfile,
  upsertCalendarEvents,
} from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const TZ = "Asia/Kolkata";
const NOW = new Date("2026-12-16T04:30:00Z"); // Wed 10:00 IST

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: TZ, settings: { wakeTime: "07:00", sleepTime: "23:00" } });
});
afterAll(() => close());

describe("recurring tasks", () => {
  it("records the completion and rolls the same task to its next date", async () => {
    const t = await createTask(db, { title: "Water plants", recurrence: "weekly:MO,TH", dueAt: new Date("2026-12-14T12:30:00Z") }, NOW);
    const next = await completeTask(db, t.id, NOW);
    expect(next.status).toBe("next");
    expect(next.completedAt).toBeNull();
    expect(next.dueAt?.toISOString()).toBe("2026-12-17T12:30:00.000Z"); // Thu, same local time
    const ctx = await buildDayContext(db, NOW);
    expect(ctx.completedToday.map((c) => c.title)).toContain("Water plants");
  });

  it("rejects malformed rules", async () => {
    await expect(createTask(db, { title: "x", recurrence: "every full moon" }, NOW)).rejects.toThrow(/Invalid recurrence/);
  });
});

describe("second brain", () => {
  it("finds ideas and decisions by meaning-ish keywords, with stemming", async () => {
    await createNote(db, {
      kind: "idea",
      title: "AI tutor for kids",
      body: "Voice-first tutor that adapts to the child's pace",
      tags: ["#AI", "edtech"],
    });
    await createNote(db, {
      kind: "decision",
      title: "Use Postgres for Steward",
      rationale: "One database means one backup and simple joins",
    });
    const tutor = await searchNotes(db, "tutoring");
    expect(tutor[0]?.note.title).toBe("AI tutor for kids");
    expect(tutor[0]?.note.tags).toEqual(["ai", "edtech"]);
    const why = await searchNotes(db, "backup", { kinds: ["decision"] });
    expect(why[0]?.note.rationale).toMatch(/one backup/);
    expect((await searchNotes(db, "", { tag: "edtech" })).length).toBe(1);
  });

  it("recalls earlier conversation with highlighted snippets", async () => {
    await appendMessage(db, "user", "I was thinking the AI tutor should start with maths for 8 year olds");
    const hits = await searchConversation(db, "tutor maths");
    expect(hits[0]?.snippet).toContain("«");
  });
});

describe("day context and /free", () => {
  it("builds free gaps around busy events and offers task, goal and rest options", async () => {
    await upsertCalendarEvents(db, [
      {
        id: "primary:standup",
        calendarId: "primary",
        summary: "Standup",
        start: new Date("2026-12-16T05:30:00Z"), // 11:00 IST
        end: new Date("2026-12-16T06:30:00Z"), // 12:00 IST
      },
      {
        id: "primary:tomorrow",
        calendarId: "primary",
        summary: "Tomorrow thing",
        start: new Date("2026-12-17T05:30:00Z"),
        end: new Date("2026-12-17T06:30:00Z"),
      },
    ]);
    await createTask(db, { title: "Reply to landlord", estMin: 15, energy: "low" }, NOW);
    await createTask(db, { title: "Write proposal", estMin: 120, energy: "high", priority: 2 }, NOW);
    await createGoal(db, { title: "Learn Rust", area: "learning" });

    const ctx = await buildDayContext(db, NOW);
    expect(ctx.events.map((e) => e.summary)).toEqual(["Standup"]);
    expect(ctx.gaps[0]).toEqual({ start: 600, end: 660 }); // 10:00-11:00
    expect(ctx.gaps[1]?.start).toBe(720); // 12:00 onwards

    const opts = freeOptions(ctx, 45, "medium");
    expect(opts.map((o) => o.kind)).toEqual(["task", "goal", "rest"]);
    const first = opts[0];
    expect(first?.kind === "task" && first.task.title).not.toBe("Write proposal"); // 120m doesn't fit 45m
    expect(freeOptions(ctx, 45, "low").map((o) => o.kind)).toEqual(["task", "rest"]);
  });

  it("versions day plans", async () => {
    await savePlan(db, "2026-12-16", { priorities: [{ title: "A" }] });
    await savePlan(db, "2026-12-16", { priorities: [{ title: "B" }], rationale: "lost the morning" });
    const plan = await latestPlan(db, "2026-12-16");
    expect(plan?.version).toBe(2);
    expect(plan?.priorities[0]?.title).toBe("B");
  });
});

describe("usage + waking range regressions", () => {
  it("aggregates usage per local day (tz parameter in GROUP BY)", async () => {
    const { recordUsage, usageByDay } = await import("../src/index.ts");
    await recordUsage(db, { route: "chat", model: "claude-opus-5-5", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 });
    await recordUsage(db, { route: "chat", model: "claude-opus-5-5", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02 });
    const rows = await usageByDay(db, new Date(Date.now() - 86_400_000), TZ);
    expect(rows.find((r) => r.route === "chat")?.costUsd).toBeCloseTo(0.03);
  });
  it("ends free time at bedtime, and handles a bedtime after midnight", async () => {
    await updateProfile(db, { settings: { wakeTime: "07:00", sleepTime: "23:30" } });
    expect((await buildDayContext(db, NOW)).gaps.at(-1)?.end).toBe(23 * 60 + 30);
    await updateProfile(db, { settings: { sleepTime: "00:30" } });
    expect((await buildDayContext(db, NOW)).gaps.at(-1)?.end).toBe(24 * 60);
  });
});
