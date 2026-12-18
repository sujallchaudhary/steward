import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DB } from "../src/db/client.ts";
import { appendMessage, currentSessionStart, historyWindow, historyWindowStartId, listChatSessions, sessionMessages, startChatSession } from "../src/services/messages.ts";
import { createTestDb } from "../src/testing.ts";

let db: DB;
let close: () => Promise<void>;
const at = (m: number) => new Date(Date.UTC(2026, 11, 19, 6, m));
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

describe("chat sessions", () => {
  it("starts with one implicit session covering the whole log", async () => {
    await appendMessage(db, "assistant", "Good morning. Your brief.", undefined, at(0), "proactive");
    await appendMessage(db, "user", "Plan my day around the dentist", undefined, at(1));
    await appendMessage(db, "assistant", "Done.", undefined, at(2));
    expect(await currentSessionStart(db)).toBe(0);
    expect((await historyWindow(db)).map((m) => m.content)).toEqual(["Good morning. Your brief.", "Plan my day around the dentist", "Done."]);
    const [only] = await listChatSessions(db);
    expect(only).toMatchObject({ id: 0, current: true, title: "Plan my day around the dentist", messages: 3 });
  });

  it("New chat: only later messages are replayed; the old chat stays readable", async () => {
    const r = await startChatSession(db, at(3));
    expect(r.started).toBe(true);
    expect(await historyWindow(db)).toEqual([]);
    expect(await historyWindowStartId(db)).toBeUndefined();

    await appendMessage(db, "user", "[photo] what do I owe here?\n[photo: receipt from Cafe Rio]", undefined, at(4));
    await appendMessage(db, "assistant", "1,240 INR.", undefined, at(5));
    expect((await historyWindow(db)).map((m) => m.content)).toEqual(["[photo] what do I owe here?\n[photo: receipt from Cafe Rio]", "1,240 INR."]);

    const list = await listChatSessions(db);
    expect(list.map((s) => [s.id === 0 ? "first" : "second", s.current, s.title, s.messages])).toEqual([
      ["second", true, "what do I owe here?", 2],
      ["first", false, "Plan my day around the dentist", 3],
    ]);
    expect((await sessionMessages(db, 0)).map((m) => m.content)).toEqual(["Good morning. Your brief.", "Plan my day around the dentist", "Done."]);
    expect((await sessionMessages(db, null)).map((m) => m.content)).toEqual(["[photo] what do I owe here?\n[photo: receipt from Cafe Rio]", "1,240 INR."]);
  });

  it("doesn't pile up empty sessions", async () => {
    const first = await startChatSession(db, at(6));
    expect(first.started).toBe(true);
    const again = await startChatSession(db, at(7));
    expect(again).toEqual({ started: false, afterMessageId: first.afterMessageId });
    expect((await listChatSessions(db)).filter((s) => s.current)).toEqual([expect.objectContaining({ messages: 0, title: null })]);
  });
});
