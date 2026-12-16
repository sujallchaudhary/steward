import { type DB, appendMessage, getTrace, recordTrace, setTraceFeedback, traceConversation } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scenarioFromTrace } from "../src/from-trace.ts";
import type { Scenario } from "../src/scenario.ts";
import * as scenarioHelpers from "../src/scenario.ts";

let db: DB;
let close: () => Promise<void>;
const AT = new Date("2026-12-16T04:30:00Z"); // 10:00 in Kolkata

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

describe("eval:from-trace", () => {
  it("prints a paste-ready scenario: seeded history, the traced turn, called() checks and a TODO rubric", async () => {
    await appendMessage(db, "assistant", "Morning! Top 3 today: invoice, deck, run.", undefined, new Date(AT.getTime() - 3_600_000), "proactive");
    await appendMessage(db, "user", "thanks", undefined, new Date(AT.getTime() - 3_000_000));
    const u = await appendMessage(db, "user", 'move the "deck" review to tomorrow', undefined, AT);
    const a = await appendMessage(db, "assistant", "Moved: Review deck → Thu 17 Dec.", undefined, new Date(AT.getTime() + 5_000));
    const t = await recordTrace(db, {
      at: AT,
      channel: "telegram",
      route: "chat",
      model: "claude-opus-5-5",
      userMessageId: u.id,
      assistantMessageId: a.id,
      tools: [
        { name: "list_tasks", ok: true },
        { name: "update_task", ok: false },
        { name: "update_task", ok: true },
        { name: "create_task", ok: false },
      ],
      costUsd: 0.0312,
      durationMs: 4200,
      stopReason: "end_turn",
    });
    await setTraceFeedback(db, t.id, { feedback: "down", note: "it moved the wrong task" }, AT);
    const trace = await getTrace(db, t.id);

    const out = scenarioFromTrace(trace, await traceConversation(db, trace), "Asia/Kolkata");
    expect(out).toContain(`id: "trace-${t.id.slice(0, 8)}"`);
    expect(out).toContain('now: "2026-12-16T10:00"');
    expect(out).toContain('timezone: "Asia/Kolkata"');
    expect(out).toContain('turns: ["move the \\"deck\\" review to tomorrow"]');
    expect(out).toContain('await appendMessage(db, "assistant", "Morning! Top 3 today: invoice, deck, run.", undefined, new Date(now.getTime() - 3600000), "proactive");');
    expect(out).toContain('await appendMessage(db, "user", "thanks", undefined, new Date(now.getTime() - 3000000));');
    expect(out).toContain('called("list_tasks"),');
    expect(out).toContain('called("update_task"),');
    expect(out).not.toContain('called("create_task")');
    expect(out).toMatch(/Failed in the trace: create_task\./);
    expect(out).toMatch(/judge: \{ rubric: "TODO: .*it moved the wrong task.*", failure: "wrong" \}/);
    expect(out).toContain("//   Moved: Review deck → Thu 17 Dec.");
    expect(out).toContain("👎");

    // The skeleton is valid TypeScript-ish JS: evaluate it with the scenario helpers and check the shape.
    const body = out.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n").trim().replace(/,$/, "");
    const make = new Function("appendMessage", "called", "notCalled", "noWrites", "dbCheck", `return (${body});`);
    const s = make(appendMessage, scenarioHelpers.called, scenarioHelpers.notCalled, scenarioHelpers.noWrites, scenarioHelpers.dbCheck) as Scenario;
    expect(s.turns).toEqual(['move the "deck" review to tomorrow']);
    expect(s.checks.map((c) => c.name)).toEqual(["calls list_tasks", "calls update_task"]);
    expect(s.judge?.failure).toBe("wrong");
    expect(typeof s.seed).toBe("function");
  });

  it("falls back to noWrites() when the turn called no tools", async () => {
    const u = await appendMessage(db, "user", "hi", undefined, AT);
    const t = await recordTrace(db, { at: AT, route: "chat", userMessageId: u.id });
    const out = scenarioFromTrace(t, await traceConversation(db, t, 0), "UTC");
    expect(out).toContain("noWrites(),");
    expect(out).toContain('now: "2026-12-16T04:30"');
    expect(out).toContain("(no reply stored)");
  });
});
