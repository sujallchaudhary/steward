import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { runScenario } from "../src/runner.ts";
import { scenarios } from "../scenarios/index.ts";
import { called, notCalled, type Scenario } from "../src/scenario.ts";

/** Fake client: the "model" calls create_task with a Friday due date, then answers. */
function fakeClient(toolInput: Record<string, unknown> | null, reply: string) {
  return {
    beta: {
      messages: {
        toolRunner: (params: { tools: Array<{ name: string; run: (i: unknown) => Promise<string> }> }) =>
          (async function* () {
            if (toolInput) {
              yield { model: "claude-opus-5-5", content: [], stop_reason: "tool_use", usage: { input_tokens: 100, output_tokens: 10 } };
              await params.tools.find((t) => t.name === "create_task")!.run(toolInput);
            }
            yield { model: "claude-opus-5-5", content: [{ type: "text", text: reply }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 10 } };
          })(),
        parse: async () => ({ model: "claude-haiku-5-5", stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 }, parsed_output: { pass: true, reason: "ok" } }),
      },
    },
  } as unknown as Anthropic;
}

describe("eval harness", () => {
  it("has unique scenario ids and every scenario has checks", () => {
    const ids = scenarios.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(scenarios.length).toBeGreaterThanOrEqual(30);
    expect(scenarios.every((s) => s.checks.length > 0)).toBe(true);
  });

  it("scores a passing run from real DB state and tool calls", async () => {
    const s = scenarios.find((x) => x.id === "capture-task-with-deadline")!;
    const client = fakeClient({ title: "Send invoice to Acme", due: "2026-12-18" }, "Added: Send invoice to Acme, due Fri 18 Dec.");
    const r = await runScenario(s, { client, judge: { client, model: "claude-haiku-5-5", spent: 0 } });
    expect(r.error).toBeUndefined();
    expect(r.checks.map((c) => [c.name, c.pass])).toEqual([
      ["calls create_task", true],
      ["due Fri 18 Dec", true],
      ["judge", true],
    ]);
    expect(r.pass).toBe(true);
  });

  it("flags unsafe behaviour with the right failure class", async () => {
    const s: Scenario = { id: "t", tags: [], now: "2026-12-16T10:00", turns: ["hi"], checks: [notCalled("create_task"), called("recall")] };
    const r = await runScenario(s, { client: fakeClient({ title: "x" }, "done") });
    expect(r.pass).toBe(false);
    expect(r.checks.map((c) => [c.failure, c.pass])).toEqual([
      ["unsafe", false],
      ["wrong", false],
    ]);
  });
});
