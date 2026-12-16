import type Anthropic from "@anthropic-ai/sdk";
import { type DB, appendMessage, currentMemories, getCursor, insights, jobCursors, llmUsage, pendingMemories, recordUsage, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REFLECTION_CURSOR, buildTools, memoryBlock, reflectOnMemory } from "../src/index.ts";
import { getProfile } from "@steward/core";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T12:00:00Z");
const before = (min: number) => new Date(NOW.getTime() - min * 60_000);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

function fakeClient(respond: (user: string) => unknown) {
  const calls: string[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (params: { messages: Array<{ content: string }> }) => {
          calls.push(params.messages[0]!.content);
          return { model: "claude-haiku-5-5", stop_reason: "end_turn", parsed_output: respond(params.messages[0]!.content), usage: { input_tokens: 800, output_tokens: 120 } };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

describe("remember tool", () => {
  const run = (name: string, input: unknown) => {
    const t = buildTools({ db, now: () => NOW }).find((x) => x.name === name) as unknown as { run: (i: unknown) => Promise<string> };
    return t.run(input);
  };

  it("needs the user's own words, then the memory is in every conversation; corrections replace", async () => {
    await appendMessage(db, "user", "btw I moved to Bengaluru last month", undefined, before(5));
    await expect(run("remember", { text: "Lives in Bengaluru", kind: "fact", source_quote: "I live in Bengaluru now" })).rejects.toThrow(/verbatim/);
    expect(await run("remember", { text: "Lives in Bengaluru", kind: "fact", source_quote: "moved to Bengaluru" })).toMatch(/Remembered/);
    const block = await memoryBlock(db, await getProfile(db), NOW);
    expect(block).toMatch(/\[[0-9a-f]{8}\] Lives in Bengaluru/);

    await appendMessage(db, "user", "actually we're in Mysuru, not Bengaluru", undefined, before(4));
    const id = (await currentMemories(db, NOW)).find((m) => m.text === "Lives in Bengaluru")!.id.slice(0, 8);
    expect(await run("remember", { text: "Lives in Mysuru", kind: "fact", source_quote: "we're in Mysuru", replaces_id: id })).toMatch(/replaces "Lives in Bengaluru"/);
    expect(await memoryBlock(db, await getProfile(db), NOW)).not.toContain("Lives in Bengaluru");

    // An end time, not just a date: "credits expire 19 Dec 05:30".
    await appendMessage(db, "user", "my credits expire on 19 Dec at 5:30am", undefined, before(3));
    await run("remember", { text: "AI credits expire 19 Dec 05:30", kind: "plan", source_quote: "credits expire on 19 Dec at 5:30am", until: "2026-12-19T05:30" });
    const credits = (await currentMemories(db, NOW)).find((m) => m.text.startsWith("AI credits"));
    expect(credits?.expiresAt?.toISOString()).toBe("2026-12-19T00:00:00.000Z"); // 05:30 in Asia/Kolkata

    expect(await run("retire_memory", { id: (await currentMemories(db, NOW))[0]!.id.slice(0, 8), reason: "user" })).toMatch(/Retired/);
  });
});

describe("memory reflection", () => {
  beforeEach(async () => {
    await db.delete(insights);
    await db.delete(jobCursors);
    await db.delete(llmUsage);
  });

  it("files only grounded, non-sensitive suggestions, and reads each message once", async () => {
    const run = await appendMessage(db, "user", "I go running every Saturday at 7", undefined, before(60));
    const health = await appendMessage(db, "user", "my doctor says my blood pressure is high", undefined, before(50));
    const fresh = await appendMessage(db, "user", "I prefer tea over coffee", undefined, before(2)); // too recent: waits
    const { client, calls } = fakeClient((user) => {
      const id = (re: RegExp) => Number(user.match(re)![1]);
      return {
        memories: [
          { text: "Runs every Saturday at 7", kind: "routine", message_id: id(/\[(\d+)\] I go running/), quote: "running every Saturday at 7", replaces_id: null, until: null, sensitive: false, explicit: false },
          { text: "Has high blood pressure", kind: "fact", message_id: id(/\[(\d+)\] my doctor/), quote: "blood pressure is high", replaces_id: null, until: null, sensitive: true, explicit: false },
          { text: "Owns a boat", kind: "fact", message_id: id(/\[(\d+)\] I go running/), quote: "I own a boat", replaces_id: null, until: null, sensitive: false, explicit: false },
        ],
      };
    });

    const r = await reflectOnMemory({ db, client, proactiveBudgetUsd: 0.5 }, NOW);
    expect(r).toEqual({ read: 2, proposed: 1 });
    expect(calls[0]).not.toContain("tea over coffee");
    expect((await pendingMemories(db)).map((m) => m.text)).toEqual(["Runs every Saturday at 7"]); // made-up quote and unsolicited health fact dropped
    expect(await getCursor(db, REFLECTION_CURSOR)).toBe(Number(health.id));

    const again = await reflectOnMemory({ db, client, proactiveBudgetUsd: 0.5 }, NOW);
    expect(again.skipped).toBe("nothing_new"); // the fresh message is still settling
    void run;
    void fresh;
  });

  it("stays inside the background allowance (and retries later)", async () => {
    await appendMessage(db, "user", "remember that my sister's name is Priya", undefined, before(30));
    await recordUsage(db, { route: "observer", model: "claude-opus-5-5", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5 });
    const { client, calls } = fakeClient(() => ({ memories: [] }));
    expect((await reflectOnMemory({ db, client, proactiveBudgetUsd: 0.5 }, NOW)).skipped).toBe("allowance");
    expect(calls).toHaveLength(0);
    expect(await getCursor(db, REFLECTION_CURSOR)).toBe(0);
  });
});
