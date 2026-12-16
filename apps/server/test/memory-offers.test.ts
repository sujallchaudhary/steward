import { type DB, currentMemories, pendingMemories, remember, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleButton } from "../src/buttons.ts";
import { offerMemories } from "../src/jobs.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T15:00:00Z");

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

describe("memory suggestions in chat", () => {
  it("asks about each suggestion once, at most 3 a day, and the buttons decide it", async () => {
    for (const t of ["Plays chess on Sundays", "Learning Spanish", "Has a dog called Momo", "Commutes by metro"]) {
      await remember(db, { text: t, kind: "fact", source: "reflection", quote: t.toLowerCase() }, NOW);
    }
    const sent: Array<{ text: string; data: string[] }> = [];
    const notifier = { send: async (text: string, buttons?: Array<Array<{ data: string }>>) => (sent.push({ text, data: buttons?.flat().map((b) => b.data) ?? [] }), 1) };

    expect(await offerMemories({ db, notifier }, NOW)).toBe(3);
    expect(sent[0]!.text).toContain("Should I remember this?");
    expect(await offerMemories({ db, notifier }, NOW)).toBe(1); // the 4th; the first 3 are never asked twice
    expect(await offerMemories({ db, notifier }, NOW)).toBe(0);

    const [keep, no] = [sent[0]!.data[0]!, sent[1]!.data[1]!];
    await handleButton({ db, tz: async () => "Asia/Kolkata" }, keep, NOW);
    await handleButton({ db, tz: async () => "Asia/Kolkata" }, no, NOW);
    expect((await currentMemories(db, NOW)).map((m) => m.text)).toEqual(["Plays chess on Sundays"]);
    expect((await pendingMemories(db)).map((m) => m.text)).toEqual(["Has a dog called Momo", "Commutes by metro"]);
  });
});
