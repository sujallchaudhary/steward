import { type DB, createTask, currentMode, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chunkText, createBot } from "../src/bot.ts";
import { loadEnv } from "../src/env.ts";
import type { BotDeps } from "../src/bot.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T08:30:00Z");
const ME = 4242;
const log = pino({ level: "silent" });

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

const botInfo = {
  id: 1,
  is_bot: true as const,
  first_name: "Steward",
  username: "steward_test_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
};

let sent: Array<{ chat_id: number; text: string }>;
let agentCalls: string[];

function makeBot(opts: { linked?: boolean; linkChat?: BotDeps["linkChat"] } = {}) {
  const allowedChatId = opts.linked === false ? undefined : ME;
  const bot = createBot({
    token: "123456:TEST-TOKEN-xxxxxxxxxxxxxxxxxxxx",
    allowedChatId,
    linkChat: opts.linkChat,
    db,
    log,
    now: () => NOW,
    botInfo: botInfo as never,
    onText: async (text) => {
      agentCalls.push(text);
      return `echo: ${text}`;
    },
  });
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "sendMessage") sent.push(payload as { chat_id: number; text: string });
    return { ok: true, result: true } as never;
  });
  return bot;
}

let updateId = 1;
function textUpdate(chatId: number, text: string) {
  const isCommand = text.startsWith("/");
  return {
    update_id: updateId++,
    message: {
      message_id: updateId,
      date: Math.floor(NOW.getTime() / 1000),
      chat: { id: chatId, type: "private" as const, first_name: "U" },
      from: { id: chatId, is_bot: false, first_name: "U" },
      text,
      ...(isCommand && { entities: [{ type: "bot_command" as const, offset: 0, length: text.split(" ")[0]!.length }] }),
    },
  };
}

beforeEach(() => {
  sent = [];
  agentCalls = [];
});

describe("bot", () => {
  it("tells an unlinked user how to link from the dashboard and does nothing else", async () => {
    await makeBot({ linked: false }).handleUpdate(textUpdate(999, "hello"));
    expect(sent[0]?.text).toContain("Connectors → Telegram");
    expect(agentCalls).toEqual([]);
  });

  it("links a chat with a one-time code from the dashboard deep link", async () => {
    const linked: Array<[string, number]> = [];
    const linkChat = async (code: string, chatId: number) => {
      linked.push([code, chatId]);
      return code === "GoodCode12";
    };
    await makeBot({ linked: false, linkChat }).handleUpdate(textUpdate(777, "/start link-GoodCode12"));
    expect(linked).toEqual([["GoodCode12", 777]]);
    expect(sent.at(-1)?.text).toContain("Linked");
    await makeBot({ linked: false, linkChat }).handleUpdate(textUpdate(777, "/link WrongCode99"));
    expect(sent.at(-1)?.text).toContain("invalid or has expired");
    expect(agentCalls).toEqual([]); // link attempts never reach the agent
  });

  it("silently ignores strangers once linked", async () => {
    await makeBot().handleUpdate(textUpdate(999, "hello"));
    expect(sent).toEqual([]);
    expect(agentCalls).toEqual([]);
  });

  it("routes free text from the owner to the agent", async () => {
    await makeBot().handleUpdate(textUpdate(ME, "what should I do next?"));
    expect(agentCalls).toEqual(["what should I do next?"]);
    expect(sent.at(-1)?.text).toBe("echo: what should I do next?");
  });

  it("handles /break and /back without the LLM", async () => {
    const bot = makeBot();
    await bot.handleUpdate(textUpdate(ME, "/break 2h"));
    expect(sent.at(-1)?.text).toContain("until Wed 16 Dec 16:00");
    expect((await currentMode(db, NOW))?.kind).toBe("break");
    await bot.handleUpdate(textUpdate(ME, "/back"));
    expect(await currentMode(db, NOW)).toBeNull();
    expect(agentCalls).toEqual([]);
  });

  it("rejects unparseable durations", async () => {
    await makeBot().handleUpdate(textUpdate(ME, "/focus forever"));
    expect(sent.at(-1)?.text).toContain("Couldn't read");
  });
});

function callbackUpdate(chatId: number, data: string) {
  return {
    update_id: updateId++,
    callback_query: {
      id: String(updateId),
      chat_instance: "ci",
      from: { id: chatId, is_bot: false, first_name: "U" },
      data,
      message: {
        message_id: 77,
        date: Math.floor(NOW.getTime() / 1000),
        chat: { id: chatId, type: "private" as const, first_name: "U" },
        text: "nudge",
      },
    },
  };
}

describe("buttons", () => {
  it("/free offers options as buttons, and pressing one starts focus without the LLM", async () => {
    await createTask(db, { title: "Reply to landlord", estMin: 15 }, NOW);
    const calls: string[] = [];
    const bot = makeBot();
    bot.api.config.use(async (_p, method, payload) => {
      calls.push(method);
      if (method === "sendMessage") sent.push(payload as { chat_id: number; text: string });
      return { ok: true, result: true } as never;
    });
    await bot.handleUpdate(textUpdate(ME, "/free 30 low"));
    const markup = (sent.at(-1) as unknown as { reply_markup: { inline_keyboard: Array<Array<{ callback_data: string }>> } }).reply_markup;
    const taskButton = markup.inline_keyboard[0]![0]!.callback_data;
    expect(taskButton).toMatch(/^f:t:[0-9a-f]{8}:15$/);

    await bot.handleUpdate(callbackUpdate(ME, taskButton));
    expect((await currentMode(db, NOW))?.note).toBe("Reply to landlord");
    expect(calls).toContain("answerCallbackQuery");
    expect(calls).toContain("editMessageReplyMarkup"); // keyboard removed: one press only
    expect(agentCalls).toEqual([]);
  });

  it("ignores button presses from anyone else", async () => {
    const before = await currentMode(db, NOW);
    await makeBot().handleUpdate(callbackUpdate(999, "f:r:-:30"));
    expect(await currentMode(db, NOW)).toEqual(before);
  });
});

describe("chunkText", () => {
  it("splits long text on line boundaries", () => {
    const text = Array.from({ length: 10 }, (_, i) => `line ${i} ${"x".repeat(50)}`).join("\n");
    const chunks = chunkText(text, 130);
    expect(chunks.every((c) => c.length <= 130)).toBe(true);
    expect(chunks.join("\n")).toBe(text);
  });
});

describe("env", () => {
  it("reports missing variables clearly and treats empty strings as unset", () => {
    // Only bootstrap settings are required; everything else is managed from the dashboard.
    expect(() => loadEnv({ TELEGRAM_BOT_TOKEN: "" })).toThrow(/DATABASE_URL[\s\S]*APP_SECRET/);
    expect(loadEnv({ DATABASE_URL: "postgres://u:p@localhost:5432/s", APP_SECRET: "x".repeat(32) }).TELEGRAM_BOT_TOKEN).toBeUndefined();
    const env = loadEnv({
      TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuv",
      DATABASE_URL: "postgres://u:p@localhost:5432/steward",
      TELEGRAM_ALLOWED_CHAT_ID: "",
      APP_SECRET: "x".repeat(32),
    });
    expect(env.TELEGRAM_ALLOWED_CHAT_ID).toBeUndefined();
    expect(env.PORT).toBe(8080);
  });
});

describe("env: dashboard-managed settings", () => {
  it("doesn't default budgets or the provider (a default would lock the dashboard field)", () => {
    const env = loadEnv({ DATABASE_URL: "postgres://u:p@localhost:5432/s", APP_SECRET: "x".repeat(32) });
    expect(env.STEWARD_PROVIDER).toBeUndefined();
    expect(env.DAILY_LLM_BUDGET_USD).toBeUndefined();
  });
});

describe("env: any provider", () => {
  it("accepts every provider in STEWARD_PROVIDER", () => {
    const base = { DATABASE_URL: "postgres://u:p@localhost:5432/s", APP_SECRET: "x".repeat(32) };
    for (const p of ["anthropic", "bedrock", "openai", "google", "openrouter", "ollama", "openai-compatible", "groq", "azure"]) expect(loadEnv({ ...base, STEWARD_PROVIDER: p }).STEWARD_PROVIDER).toBe(p);
    expect(() => loadEnv({ ...base, STEWARD_PROVIDER: "nope" })).toThrow(/STEWARD_PROVIDER/);
  });
});
