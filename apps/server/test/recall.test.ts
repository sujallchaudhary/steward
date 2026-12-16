import { type DB, addLearningItem, getRecallCard, recallCards, updateLearningItem, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBot } from "../src/bot.ts";
import { handleButton, startQuiz } from "../src/buttons.ts";
import { RuntimeConfig } from "../src/config.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { offerRecall } from "../src/jobs.ts";
import { WhatsAppRuntime } from "../src/whatsapp.ts";

let db: DB;
let close: () => Promise<void>;
const SAVED = new Date("2026-12-10T10:00:00Z");
const NOW = new Date("2026-12-16T15:00:00Z"); // 20:30 in Kolkata
const deps = () => ({ db, tz: async () => "Asia/Kolkata" });

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  for (const [title, takeaway] of [
    ["Ownership chapter", "Each value has one owner"],
    ["Borrowing chapter", "Many readers or one writer"],
    ["Traits chapter", "Traits are shared behaviour"],
  ] as const) {
    const at = new Date(SAVED.getTime() + (await db.select().from(recallCards)).length * 60_000); // distinct due times
    const { item } = await addLearningItem(db, { title }, at);
    await updateLearningItem(db, item.id, { status: "done", takeaway }, at);
  }
});
afterAll(() => close());

function recorder() {
  const sent: Array<{ text: string; data: string[] }> = [];
  const notifier = { send: async (text: string, buttons?: Array<Array<{ data: string }>>) => (sent.push({ text, data: buttons?.flat().map((b) => b.data) ?? [] }), 1) };
  return { sent, notifier };
}

describe("recall in chat", () => {
  it("evening offer: at most 2 due cards a day, each once a day, again on later days", async () => {
    const { sent, notifier } = recorder();
    expect(await offerRecall({ db, notifier }, NOW)).toBe(2);
    expect(sent[0]!.text).toContain("What was your main takeaway from “Ownership chapter”?");
    expect(sent[0]!.data).toEqual([expect.stringMatching(/^q:[0-9a-f]{8}:show$/)]);
    expect(await offerRecall({ db, notifier }, new Date(NOW.getTime() + 60_000))).toBe(0); // daily cap reached

    const tomorrow = new Date(NOW.getTime() + 86_400_000);
    expect(await offerRecall({ db, notifier }, tomorrow)).toBe(2); // still unrated, so still due
    expect(sent).toHaveLength(4);
  });

  it("show answer → rating buttons → rating schedules the next review", async () => {
    const { sent, notifier } = recorder();
    const later = new Date(NOW.getTime() + 2 * 86_400_000);
    await offerRecall({ db, notifier }, later);
    const show = sent[0]!.data[0]!;
    const ref = show.split(":")[1]!;

    const revealed = await handleButton(deps(), show, later);
    expect(revealed.toast).toBe("");
    expect(revealed.replies[0]!.text).toContain("💡 Each value has one owner");
    const buttons = revealed.replies[0]!.buttons!;
    expect(buttons[0]!.map((b) => b.data)).toEqual([`q:${ref}:1`, `q:${ref}:2`, `q:${ref}:3`, `q:${ref}:4`]);
    expect(buttons[0]![2]!.text).toMatch(/^🙂 Good · \d+d$/);
    expect(buttons[1]![0]!.data).toBe(`q:${ref}:x`);

    const rated = await handleButton(deps(), `q:${ref}:3`, later);
    expect(rated.toast).toMatch(/^✅ Next review in \d+ days$/);
    expect(rated.replies).toEqual([]); // evening cards don't chain
    const card = await getRecallCard(db, ref);
    expect(card.lastReviewAt).toEqual(later);
    expect(card.dueAt.getTime()).toBeGreaterThan(later.getTime() + 86_400_000);
  });

  it("/quiz chains through due cards until none are left", async () => {
    const at = new Date(NOW.getTime() + 3 * 86_400_000);
    let r = await startQuiz(db, at);
    const seen: string[] = [];
    while (r.replies[0]?.buttons) {
      const show = r.replies[0].buttons[0]![0]!.data;
      expect(show).toMatch(/:show:n$/);
      seen.push(show.split(":")[1]!);
      const revealed = await handleButton(deps(), show, at);
      r = await handleButton(deps(), revealed.replies[0]!.buttons![0]![3]!.data, at); // Easy
    }
    expect(seen).toHaveLength(2); // the card rated Good above isn't due yet
    expect(r.replies[0]!.text).toContain("That's everything due");
    expect((await startQuiz(db, at)).replies[0]!.text).toContain("Nothing to recall right now");
  });

  it("stop asking suspends the card", async () => {
    const [row] = await db.select().from(recallCards).limit(1);
    const r = await handleButton(deps(), `q:${row!.id.slice(0, 8)}:x`, NOW);
    expect(r.toast).toContain("won't ask");
    expect((await getRecallCard(db, row!.id)).suspendedAt).toEqual(NOW);
  });
});

describe("/quiz on both channels", () => {
  beforeAll(async () => {
    const past = new Date(Date.now() - 5 * 86_400_000);
    const { item } = await addLearningItem(db, { title: "Pattern matching" }, past);
    await updateLearningItem(db, item.id, { status: "done", takeaway: "Matches must be exhaustive" }, past);
  });

  it("Telegram: /quiz sends the question with a Show answer button", async () => {
    const calls: Array<{ method: string; payload: { text?: string; reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> } } }> = [];
    const b = createBot({
      token: "123456:TEST-TOKEN-xxxxxxxxxxxxxxxxxxxx",
      allowedChatId: 7,
      db,
      log: pino({ level: "silent" }),
      botInfo: { id: 1, is_bot: true, first_name: "S", username: "s_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false, can_manage_bots: false } as never,
      onText: async () => "ok",
    });
    b.api.config.use(async (_prev, method, payload) => (calls.push({ method, payload: payload as never }), { ok: true, result: true }) as never);
    await b.handleUpdate({
      update_id: 1,
      message: { message_id: 1, date: 0, chat: { id: 7, type: "private", first_name: "U" }, from: { id: 7, is_bot: false, first_name: "U" }, text: "/quiz", entities: [{ type: "bot_command", offset: 0, length: 5 }] },
    });
    const sent = calls.find((c) => c.method === "sendMessage")!;
    expect(sent.payload.text).toContain("🧠 Quick recall");
    expect(sent.payload.reply_markup!.inline_keyboard[0]![0]!.callback_data).toMatch(/^q:[0-9a-f]{8}:show:n$/);
  });

  it("WhatsApp: /quiz, then numbered replies reveal and rate", async () => {
    const SECRET = "w".repeat(40);
    const sent: string[] = [];
    const fakeSock = {
      user: { id: "447700900123:5@s.whatsapp.net" },
      sendMessage: async (_to: string, c: { text: string }) => void sent.push(c.text),
      readMessages: async () => {},
      sendPresenceUpdate: async () => {},
    };
    const config = await RuntimeConfig.load(new IntegrationStore(db, SECRET), {});
    await config.update("whatsapp", { enabled: "on", ownerNumber: "+91 98765 43210" });
    const rt = new WhatsAppRuntime({ db, secret: SECRET, config, log: pino({ level: "silent" }), onText: async () => "agent", loginLink: async () => "x", buttons: deps() });
    Object.assign(rt, { sock: fakeSock, state: "open" });
    const say = (text: string) =>
      (rt as unknown as { handle(s: unknown, m: unknown): Promise<void> }).handle(fakeSock, {
        key: { remoteJid: "919876543210@s.whatsapp.net", fromMe: false, id: Math.random().toString(36) },
        message: { conversation: text },
      });

    await say("/quiz");
    expect(sent.at(-1)).toMatch(/🧠 Quick recall[\s\S]*1\. 👀 Show answer/);
    await say("1");
    expect(sent.at(-1)).toMatch(/💡 [\s\S]*2\. 😵 Again · \S+\n3\. 😬 Hard[\s\S]*6\. 🚫 Stop asking/);
    await say("4");
    expect(sent.some((t) => /^✅ Next review in /.test(t))).toBe(true);
  });
});
