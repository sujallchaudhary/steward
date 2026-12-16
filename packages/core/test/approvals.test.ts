import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DB,
  ApprovalError,
  buildDayContext,
  createTask,
  decideApproval,
  listApprovals,
  proposeApproval,
  proposeBlocksForPlan,
  recoverApprovals,
  savePlan,
  updateProfile,
  upsertCalendarEvents,
  validateBlocks,
} from "../src/index.ts";
import { approvals } from "../src/db/schema.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const at = (s: string) => new Date(`${s}+05:30`);
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata", settings: { wakeTime: "07:00", sleepTime: "23:00" } });
});
afterAll(() => close());

describe("approval gate", () => {
  it("runs an approved action exactly once, even when approved twice at the same time", async () => {
    let runs = 0;
    const exec = { test_action: async () => (runs++, "done") };
    const a = await proposeApproval(db, { kind: "test_action", summary: "do it", payload: { x: 1 } }, at("2026-12-16T10:00:00"));
    const results = await Promise.allSettled([
      decideApproval(db, a.id, "approve", exec, at("2026-12-16T10:01:00")),
      decideApproval(db, a.id, "approve", exec, at("2026-12-16T10:01:00")),
    ]);
    expect(runs).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")?.status === "rejected" && (results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(ApprovalError);
  });

  it("declines, expires, records executor failures, and marks interrupted runs uncertain", async () => {
    const exec = { boom: async () => { throw new Error("Google said no"); } };
    const d = await proposeApproval(db, { kind: "boom", summary: "x", payload: {} }, at("2026-12-16T10:00:00"));
    expect((await decideApproval(db, d.id, "decline", exec, at("2026-12-16T10:01:00"))).status).toBe("declined");

    const e = await proposeApproval(db, { kind: "boom", summary: "x", payload: {}, ttlMinutes: 10 }, at("2026-12-16T10:00:00"));
    await expect(decideApproval(db, e.id, "approve", exec, at("2026-12-16T11:00:00"))).rejects.toThrow(/expired/);

    const f = await proposeApproval(db, { kind: "boom", summary: "x", payload: {} }, at("2026-12-16T10:00:00"));
    const failed = await decideApproval(db, f.id, "approve", exec, at("2026-12-16T10:01:00"));
    expect([failed.status, failed.result]).toEqual(["failed", "Google said no"]);

    const g = await proposeApproval(db, { kind: "boom", summary: "x", payload: {} }, at("2026-12-16T10:00:00"));
    const { eq } = await import("drizzle-orm");
    await db.update(approvals).set({ status: "executing" }).where(eq(approvals.id, g.id));
    await recoverApprovals(db, at("2026-12-16T10:05:00"));
    expect((await listApprovals(db, ["uncertain"])).map((x) => x.id)).toContain(g.id);
  });
});

describe("focus blocks", () => {
  it("fits today's priorities into free time around meetings, and validates proposals", async () => {
    const now = at("2026-12-16T09:00:00");
    const a = await createTask(db, { title: "Write proposal", estMin: 90 }, now);
    const b = await createTask(db, { title: "Review PR", estMin: 30 }, now);
    await savePlan(db, "2026-12-16", { priorities: [{ taskId: a.id, title: a.title }, { taskId: b.id, title: b.title }] });
    await upsertCalendarEvents(db, [{ id: "p:standup", calendarId: "primary", summary: "Standup", start: at("2026-12-16T10:00:00"), end: at("2026-12-16T10:30:00") }]);
    const ctx = await buildDayContext(db, now);
    const blocks = proposeBlocksForPlan(ctx);
    const local = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" });
    expect(blocks.map((x) => [x.title, local(x.start), local(x.end)])).toEqual([
      ["Write proposal", "10:30", "12:00"], // 09:15-10:00 too short for 90 min → after standup
      ["Review PR", "12:00", "12:30"],
    ]);
    expect(validateBlocks(ctx, blocks)).toBeNull();
    expect(validateBlocks(ctx, [{ title: "Clash", start: at("2026-12-16T10:15:00").toISOString(), end: at("2026-12-16T11:00:00").toISOString() }])).toMatch(/overlaps/);
    expect(validateBlocks(ctx, [{ title: "Old", start: at("2026-12-16T08:00:00").toISOString(), end: at("2026-12-16T08:30:00").toISOString() }])).toMatch(/past/);
  });
});
