import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ChatTurn,
  type DB,
  appendMessage,
  archiveRoutine,
  decideRoutine,
  findRoutineCandidates,
  getRoutine,
  listRoutines,
  proposeRoutine,
  recentChatTurns,
  recordRoutineFetch,
  recordTrace,
  restoreRoutine,
  routineSnapshotLines,
  routineUses,
  routines,
  settleRoutineUses,
  toolSignature,
  traces,
  updateRoutine,
} from "../src/index.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

const turn = (id: string, h: number, tools: string[], userText = "do the invoices"): ChatTurn => ({ traceId: id, at: hoursAgo(h), userMessageId: Number(id.replace(/\D/g, "")) || 1, userText, tools });
const INVOICE = ["list_tasks", "create_task", "set_reminder", "save_note"];

describe("routine detection (code only)", () => {
  it("finds a repeated multi-step sequence across turns at least 12 h apart", () => {
    const c = findRoutineCandidates([turn("t1", 200, INVOICE), turn("t2", 20, [...INVOICE.slice(0, 3), "list_tasks", "save_note"])], [], NOW);
    expect(c).toHaveLength(1);
    expect(c[0]!.origin).toBe("detected");
    expect(c[0]!.signature).toBe(toolSignature(INVOICE));
    expect(c[0]!.tools).toEqual(["list_tasks", "create_task", "set_reminder", "list_tasks", "save_note"]);
  });

  it("ignores one-off turns, short turns, quick retries, old turns and dissimilar sequences", () => {
    expect(findRoutineCandidates([turn("t1", 20, INVOICE)], [], NOW)).toEqual([]); // once
    expect(findRoutineCandidates([turn("t1", 200, ["list_tasks", "create_task"]), turn("t2", 20, ["list_tasks", "create_task"])], [], NOW)).toEqual([]); // < 3 calls
    expect(findRoutineCandidates([turn("t1", 2, INVOICE), turn("t2", 1, INVOICE)], [], NOW)).toEqual([]); // a retry, not a routine
    expect(findRoutineCandidates([turn("t1", 40 * 24, INVOICE), turn("t2", 20, INVOICE)], [], NOW)).toEqual([]); // outside 30 days
    expect(findRoutineCandidates([turn("t1", 200, INVOICE), turn("t2", 20, ["get_day", "replan_day", "pin_block"])], [], NOW)).toEqual([]);
  });

  it("never re-proposes a known signature (rejected or archived routines included)", () => {
    expect(findRoutineCandidates([turn("t1", 200, INVOICE), turn("t2", 20, INVOICE)], [toolSignature(INVOICE)], NOW)).toEqual([]);
  });

  it('"remember how to do this" takes the turns just before it, unless save_routine already ran', () => {
    const turns = [turn("t1", 30, ["get_day"]), turn("t2", 2, ["list_tasks", "create_task", "set_reminder"], "sort my invoices"), turn("t3", 1, [], "great, remember how to do this")];
    const c = findRoutineCandidates(turns, [], NOW);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ origin: "asked", tools: ["list_tasks", "create_task", "set_reminder"], quoteMessageId: 3 });
    expect(c[0]!.turns.map((t) => t.traceId)).toEqual(["t2", "t3"]);
    turns[2] = turn("t3", 1, ["save_routine"], "great, remember how to do this");
    expect(findRoutineCandidates(turns, [], NOW)).toEqual([]);
  });
});

describe("routines service", () => {
  beforeEach(async () => {
    await db.delete(routineUses);
    await db.delete(routines);
    await db.delete(traces);
  });

  it("proposals wait for the user; confirm → active; reject → archived and never filed again; nothing is deleted", async () => {
    const steps = [{ text: "List open invoice tasks", tool: "list_tasks" }, { text: "Remind me to chase unpaid ones", tool: "set_reminder" }];
    const a = await proposeRoutine(db, { name: "Monthly invoices", steps, origin: "detected", signature: "list_tasks,set_reminder" }, NOW);
    expect(a.outcome).toBe("proposed");
    expect(routineSnapshotLines(await listRoutines(db, ["active"]))).toEqual([]);
    const active = await decideRoutine(db, a.routine.id.slice(0, 8), "confirm", NOW);
    expect(active.status).toBe("active");
    expect(routineSnapshotLines([active])[0]).toMatch(/^• [0-9a-f]{8} · Monthly invoices/);

    const b = await proposeRoutine(db, { name: "Weekly planning", steps, origin: "detected", signature: "get_day,replan_day" }, NOW);
    await decideRoutine(db, b.routine.id, "reject", NOW);
    expect((await getRoutine(db, b.routine.id)).archivedReason).toBe("rejected");
    expect((await proposeRoutine(db, { name: "weekly planning!", steps, origin: "detected" }, NOW)).outcome).toBe("duplicate");
    expect((await proposeRoutine(db, { name: "Plan the week", steps, origin: "detected", signature: "get_day,replan_day" }, NOW)).outcome).toBe("duplicate");

    await expect(proposeRoutine(db, { name: "Keys", steps: [{ text: "Use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }], origin: "chat" }, NOW)).rejects.toThrow(/secret/);
    await expect(updateRoutine(db, active.id, { steps: [] }, NOW)).rejects.toThrow(/at least one step/);
    expect((await updateRoutine(db, active.id, { whenToUse: "First Monday of the month" }, NOW)).whenToUse).toBe("First Monday of the month");

    await archiveRoutine(db, active.id, NOW);
    expect(await listRoutines(db, ["active"])).toEqual([]);
    expect((await restoreRoutine(db, active.id, NOW)).status).toBe("active");
    expect(await db.select().from(routines)).toHaveLength(2);
  });

  it("credits a fetch to times_used only when its chat turn completed, once per turn", async () => {
    const { routine } = await proposeRoutine(db, { name: "Invoices", steps: [{ text: "List tasks", tool: "list_tasks" }], origin: "dashboard" }, NOW);
    const ok = hoursAgo(3);
    const failed = hoursAgo(2);
    await recordTrace(db, { at: ok, route: "chat", durationMs: 4_000, stopReason: "end_turn", tools: [{ name: "get_routine", ok: true }] });
    await recordTrace(db, { at: failed, route: "chat", durationMs: 4_000, error: "boom" });
    await recordRoutineFetch(db, routine.id, new Date(ok.getTime() + 1_000));
    await recordRoutineFetch(db, routine.id, new Date(ok.getTime() + 2_000)); // same turn: counts once
    await recordRoutineFetch(db, routine.id, new Date(failed.getTime() + 1_000));
    await recordRoutineFetch(db, routine.id, new Date(NOW.getTime() - 60_000)); // turn still running: waits
    expect(await settleRoutineUses(db, NOW)).toEqual({ counted: 1, dropped: 2 });
    const r = await getRoutine(db, routine.id);
    expect(r.timesUsed).toBe(1);
    expect(r.lastUsedAt?.getTime()).toBe(ok.getTime() + 1_000);
    expect(await settleRoutineUses(db, NOW)).toEqual({ counted: 0, dropped: 0 });
    expect(await settleRoutineUses(db, new Date(NOW.getTime() + 2 * 3_600_000))).toEqual({ counted: 0, dropped: 1 });
  });

  it("reads chat turns from traces with the user's own message and only successful tools", async () => {
    const m = await appendMessage(db, "user", "send the invoices", undefined, hoursAgo(5));
    await recordTrace(db, { at: hoursAgo(5), route: "chat", userMessageId: m.id, stopReason: "end_turn", tools: [{ name: "list_tasks", ok: true }, { name: "create_task", ok: false }] });
    await recordTrace(db, { at: hoursAgo(4), route: "chat", userMessageId: m.id, stopReason: "blocked:budget", tools: [] });
    const turns = await recentChatTurns(db, hoursAgo(48));
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ userText: "send the invoices", tools: ["list_tasks"] });
  });
});
