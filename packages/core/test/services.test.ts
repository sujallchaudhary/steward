import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DB,
  completeTask,
  createGoal,
  createTask,
  currentMode,
  endMode,
  getProfile,
  listTasks,
  parseDuration,
  parseUserDateTime,
  rankedOpenTasks,
  recentMessages,
  appendMessage,
  setMode,
  shortId,
  updateProfile,
  updateTask,
} from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T10:00:00Z");
const TZ = "Asia/Kolkata";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

describe("profile", () => {
  it("creates a default profile and patches settings without losing defaults", async () => {
    const p = await getProfile(db);
    expect(p.timezone).toBe("UTC");
    const updated = await updateProfile(db, { timezone: TZ, settings: { nudgeBudget: 2 } });
    expect(updated.timezone).toBe(TZ);
    expect(updated.settings.nudgeBudget).toBe(2);
    expect(updated.settings.morningBriefTime).toBe("08:00");
  });
  it("rejects unknown timezones", async () => {
    await expect(updateProfile(db, { timezone: "Mars/Olympus" })).rejects.toThrow(/Unknown timezone/);
  });
});

describe("tasks", () => {
  it("creates, resolves short ids, links goals and completes", async () => {
    const goal = await createGoal(db, { title: "Get fit", area: "health" });
    const t = await createTask(db, { title: "Book gym trial", goalId: shortId(goal.id) }, NOW);
    expect(t.goalId).toBe(goal.id);
    const done = await completeTask(db, shortId(t.id), NOW);
    expect(done.status).toBe("done");
    expect(done.completedAt?.toISOString()).toBe(NOW.toISOString());
    const reopened = await updateTask(db, t.id, { status: "next" }, NOW);
    expect(reopened.completedAt).toBeNull();
  });

  it("ranks overdue commitments above someday tasks and hides snoozed ones", async () => {
    await createTask(db, { title: "Someday idea" }, NOW);
    await createTask(db, { title: "Review Rahul's deck", kind: "commitment", person: "Rahul", dueAt: new Date("2026-12-15T12:00:00Z") }, NOW);
    await createTask(db, { title: "Snoozed thing", priority: 2, snoozedUntil: new Date("2026-12-20T00:00:00Z") }, NOW);
    const ranked = await rankedOpenTasks(db, NOW, TZ);
    expect(ranked[0]?.title).toBe("Review Rahul's deck");
    expect(ranked.find((t) => t.title === "Snoozed thing")).toBeUndefined();
  });

  it("searches across title and person", async () => {
    const found = await listTasks(db, { search: "rahul" });
    expect(found.map((t) => t.title)).toContain("Review Rahul's deck");
  });
});

describe("modes", () => {
  it("tracks the active mode and expires timed modes", async () => {
    await setMode(db, "focus", { until: new Date(NOW.getTime() + 90 * 60_000) }, NOW);
    expect((await currentMode(db, NOW))?.kind).toBe("focus");
    expect(await currentMode(db, new Date(NOW.getTime() + 91 * 60_000))).toBeNull();
    await setMode(db, "break", {}, NOW);
    expect((await currentMode(db, NOW))?.kind).toBe("break");
    await endMode(db, NOW);
    expect(await currentMode(db, NOW)).toBeNull();
  });
});

describe("messages", () => {
  it("returns recent history oldest-first", async () => {
    await appendMessage(db, "user", "one");
    await appendMessage(db, "assistant", "two");
    await appendMessage(db, "user", "three");
    const msgs = await recentMessages(db, 2);
    expect(msgs.map((m) => m.content)).toEqual(["two", "three"]);
  });
});

describe("time helpers", () => {
  it("parses durations", () => {
    expect(parseDuration("90m")).toBe(90);
    expect(parseDuration("2h")).toBe(120);
    expect(parseDuration("1h30m")).toBe(90);
    expect(parseDuration("1.5h")).toBe(90);
    expect(parseDuration("45")).toBe(45);
    expect(parseDuration("soon")).toBeNull();
  });
  it("parses local and offset datetimes", () => {
    expect(parseUserDateTime("2026-12-17 09:00", TZ).toISOString()).toBe("2026-12-17T03:30:00.000Z");
    expect(parseUserDateTime("2026-12-17", TZ).toISOString()).toBe("2026-12-17T18:29:00.000Z");
    expect(parseUserDateTime("2026-12-17T09:00:00Z", TZ).toISOString()).toBe("2026-12-17T09:00:00.000Z");
  });
});

describe("modes regression", () => {
  it("starting a mode never ends one that begins later (backdated breaks)", async () => {
    const { modes } = await import("../src/db/schema.ts");
    const later = await setMode(db, "focus", { until: new Date("2026-12-20T11:00:00Z") }, new Date("2026-12-20T10:00:00Z"));
    await setMode(db, "break", { until: new Date("2026-12-19T13:00:00Z") }, new Date("2026-12-19T12:00:00Z"));
    const { eq } = await import("drizzle-orm");
    const [row] = await db.select().from(modes).where(eq(modes.id, later.id));
    expect(row?.endedAt).toBeNull();
  });
});
