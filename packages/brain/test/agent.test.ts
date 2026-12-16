import type Anthropic from "@anthropic-ai/sdk";
import { desc } from "drizzle-orm";
import { type DB, appendMessage, currentMode, getProfile, listGoals, listTasks, recentMessages, toolCalls, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTools, respond, toHistory } from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T08:30:00Z"); // 14:00 in Kolkata
const now = () => NOW;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

type ToolList = ReturnType<typeof buildTools>;
const tool = (tools: ToolList, name: string) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t as unknown as { run: (input: unknown) => Promise<string>; parse: (input: unknown) => unknown };
};

describe("tools", () => {
  const tools = () => buildTools({ db, now });

  it("creates goals and tasks with local due dates and goal links", async () => {
    const g = await tool(tools(), "create_goal").run({ title: "Learn Rust", area: "learning", why: "systems work" });
    const goalShort = g.match(/Created goal: ([0-9a-f]{8})/)?.[1];
    expect(goalShort).toBeTruthy();

    const out = await tool(tools(), "create_task").run({
      title: "Send invoice to Acme",
      due: "2026-12-17T10:00",
      goal_id: goalShort,
    });
    expect(out).toContain("due Thu 17 Dec 10:00");
    const [t] = await listTasks(db, { search: "invoice" });
    expect(t?.dueAt?.toISOString()).toBe("2026-12-17T04:30:00.000Z");
    expect(t?.goalId).toBeTruthy();
  });

  it("marks tasks done via short id and reports unknown ids as tool errors", async () => {
    const [t] = await listTasks(db, { search: "invoice" });
    const out = await tool(tools(), "update_task").run({ id: t!.id.slice(0, 8), status: "done" });
    expect(out).toContain("done");
    await expect(tool(tools(), "update_task").run({ id: "ffffffff", status: "done" })).rejects.toThrow(/No record/);
  });

  it("sets timed modes and ends them", async () => {
    const out = await tool(tools(), "set_mode").run({ mode: "break", duration: "2h", note: "movie" });
    expect(out).toContain("break until Wed 16 Dec 16:00");
    expect((await currentMode(db, NOW))?.kind).toBe("break");
    await tool(tools(), "set_mode").run({ mode: "available" });
    expect(await currentMode(db, NOW)).toBeNull();
  });

  it("appends to the Manual of Me only with a verbatim user quote, and marks onboarding", async () => {
    await appendMessage(db, "user", "Honestly, just be blunt with me — I prefer   blunt feedback.");
    await expect(
      tool(tools(), "update_manual").run({ mode: "append", markdown: "- Loves surprises.", source_quote: "I love surprises" }),
    ).rejects.toThrow(/verbatim quote/);
    await expect(tool(tools(), "update_manual").run({ mode: "append", markdown: "- Prefers blunt feedback." })).rejects.toThrow(
      /verbatim quote/,
    );
    await expect(
      tool(tools(), "update_manual").run({
        mode: "append",
        markdown: "- key sk-ant-abcdefghijklmnop123",
        source_quote: "be blunt with me",
      }),
    ).rejects.toThrow(/password or key/);
    await tool(tools(), "update_manual").run({
      mode: "append",
      markdown: "- Prefers blunt feedback.",
      source_quote: "I prefer blunt feedback",
    });
    await tool(tools(), "update_profile").run({ wake_time: "06:45", mark_onboarded: true });
    const p = await getProfile(db);
    expect(p.manualMd).toContain("blunt");
    expect(p.settings.wakeTime).toBe("06:45");
    expect(p.onboardedAt).toBeTruthy();
  });

  it("rejects malformed input at the schema level", () => {
    expect(() => tool(tools(), "create_goal").parse({ title: "" })).toThrow();
  });
});

describe("respond()", () => {
  it("sends an append-only request with a trailing state snapshot and persists both turns", async () => {
    let captured: Record<string, unknown> | undefined;
    const fakeClient = {
      beta: {
        messages: {
          toolRunner: (params: Record<string, unknown>) => {
            captured = params;
            return (async function* () {
              // Simulate the runner: a tool-use turn, the tool runs, then the final answer.
              yield { model: "claude-opus-5-5", content: [], stop_reason: "tool_use", usage: { input_tokens: 1000, output_tokens: 100 } };
              await tool(params.tools as ToolList, "create_goal").run({ title: "Run a 10k" });
              yield {
                model: "claude-opus-5-5",
                content: [{ type: "text", text: "Added your goal: Run a 10k." }],
                stop_reason: "end_turn",
                usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 5000 },
              };
            })();
          },
        },
      },
    } as unknown as Anthropic;

    const reply = await respond({ db, client: fakeClient, now }, "I want to run a 10k");
    expect(reply.text).toBe("Added your goal: Run a 10k.");

    const msgs = captured!.messages as Array<{ role: string; content: unknown }>;
    expect(msgs.at(-2)).toEqual({ role: "user", content: [{ type: "text", text: "I want to run a 10k", cache_control: { type: "ephemeral", ttl: "1h" } }] });
    expect(msgs.at(-1)?.role).toBe("system");
    expect(msgs.at(-1)?.content).toContain("Local date: 2026-12-16");
    expect(captured!.model).toBe("claude-opus-5-5");

    expect((await listGoals(db)).map((g) => g.title)).toContain("Run a 10k");
    const history = await recentMessages(db, 2);
    expect(history.map((m) => m.role)).toEqual(["user", "assistant"]);

    // Both API requests were costed: 2×(1000×$4 + 100×$20)/1M + 5000×$0.20/1M = $0.013
    expect(reply.costUsd).toBeCloseTo(0.013, 6);
    expect(reply.usage.cacheRead).toBe(5000);
  });

  it("audits every tool call, including failures", async () => {
    const tools = buildTools({ db, now });
    await tool(tools, "update_task").run({ id: "eeeeeeee", status: "done" }).catch(() => {});
    const rows = await db.select().from(toolCalls).orderBy(desc(toolCalls.id)).limit(1);
    expect(rows[0]).toMatchObject({ tool: "update_task", ok: false });
    expect(rows[0]?.result).toMatch(/No record/);
  });

  it("blocks oversized input and enforces the daily budget without calling the model", async () => {
    const neverCalled = { beta: { messages: { toolRunner: () => { throw new Error("should not be called"); } } } } as unknown as Anthropic;
    const long = await respond({ db, client: neverCalled, now }, "x".repeat(9000));
    expect(long.blocked).toBe("too_long");
    // $0.013 already spent today → a $0.01 budget is exhausted.
    const capped = await respond({ db, client: neverCalled, now, dailyBudgetUsd: 0.01 }, "hello");
    expect(capped.blocked).toBe("budget");
    expect(capped.text).toMatch(/budget/);
  });

  it("refuses to let a manual 'replace' silently wipe most of it", async () => {
    const tools = buildTools({ db, now });
    await tool(tools, "update_manual").run({ mode: "replace", markdown: "- " + "Important fact. ".repeat(40) });
    await expect(tool(tools, "update_manual").run({ mode: "replace", markdown: "- tiny" })).rejects.toThrow(/shrink/);
    await tool(tools, "update_manual").run({ mode: "replace", markdown: "- tiny", confirm_large_removal: true });
    expect((await getProfile(db)).manualMd).toBe("- tiny");
  });

  it("returns a gentle message on refusal", async () => {
    const fakeClient = {
      beta: {
        messages: {
          toolRunner: () =>
            (async function* () {
              yield { model: "claude-opus-5-5", content: [], stop_reason: "refusal", usage: { input_tokens: 10, output_tokens: 0 } };
            })(),
        },
      },
    } as unknown as Anthropic;
    const reply = await respond({ db, client: fakeClient, now }, "something");
    expect(reply.text).toMatch(/can't help/);
  });
});

describe("toHistory", () => {
  it("keeps leading assistant turns as context in a first user turn", () => {
    expect(
      toHistory([
        { role: "assistant", content: "Proposed: A, B, C. Accept?" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "yo" },
      ]),
    ).toEqual([
      { role: "user", content: "[Earlier messages from Steward, for context]\n\nProposed: A, B, C. Accept?\n\nhi" },
      { role: "user", content: "yo" },
    ]);
  });
  it("leaves a history that starts with the user unchanged", () => {
    const rows = [{ role: "user" as const, content: "a" }, { role: "assistant" as const, content: "b" }];
    expect(toHistory(rows)).toEqual(rows);
  });
});
