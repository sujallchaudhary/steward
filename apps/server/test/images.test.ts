import type { ChatImage } from "@steward/brain";
import { type DB, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBot } from "../src/bot.ts";
import { RuntimeConfig } from "../src/config.ts";
import { helpText } from "../src/help.ts";
import { createHttpApp } from "../src/http.ts";
import { sign } from "../src/crypto.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { WhatsAppRuntime } from "../src/whatsapp.ts";
import { finishedTurn } from "./turn-helpers.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T10:00:00Z");
const OWNER = "919876543210";
const SECRET = "s".repeat(40);
const log = pino({ level: "silent" });

const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const png = () => new Uint8Array(Buffer.from(PNG_1x1, "base64"));

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

type Call = { text: string; images?: ChatImage[] };
let calls: Call[];
let sent: string[];
let downloads: string[];
beforeEach(() => {
  calls = [];
  sent = [];
  downloads = [];
});

// ---------- Telegram ----------
const botInfo = { id: 1, is_bot: true, first_name: "S", username: "s_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false, can_manage_bots: false };

function makeBot(bytes: () => Uint8Array = png) {
  const bot = createBot({
    token: "123456:TEST-TOKEN-xxxxxxxxxxxxxxxxxxxx",
    allowedChatId: 42,
    db,
    log,
    botInfo: botInfo as never,
    albumWaitMs: 20,
    onText: async (text, meta) => (calls.push({ text, images: meta.images }), `saw ${meta.images?.length ?? 0}`),
    download: async (url) => (downloads.push(url), bytes()),
  });
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "sendMessage") sent.push((payload as { text: string }).text);
    const p = payload as { file_id?: string };
    return { ok: true, result: method === "getFile" ? { file_id: p.file_id, file_unique_id: "u", file_path: `photos/${p.file_id}.jpg` } : true } as never;
  });
  return bot;
}
let uid = 1;
const msg = (chatId: number, extra: Record<string, unknown>) => ({
  update_id: uid++,
  message: { message_id: uid, date: 0, chat: { id: chatId, type: "private", first_name: "U" }, from: { id: chatId, is_bot: false, first_name: "U" }, ...extra },
});
const photo = (id: string, size = 1000) => [
  { file_id: `${id}-small`, file_unique_id: `${id}s`, width: 90, height: 90, file_size: 100 },
  { file_id: id, file_unique_id: id, width: 1280, height: 960, file_size: size },
];

describe("Telegram photos", () => {
  it("sends the largest size with its caption to the agent", async () => {
    const bot = makeBot();
    await bot.handleUpdate(msg(42, { photo: photo("p1"), caption: "what do I owe?" }) as never);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toBe("what do I owe?");
    expect(calls[0]!.images).toEqual([{ mediaType: "image/png", data: PNG_1x1, width: 1, height: 1 }]);
    expect(downloads[0]).toMatch(/\/photos\/p1\.jpg$/);
    expect(sent.at(-1)).toBe("saw 1");
  });

  it("takes an image sent as a file, and explains instead of downloading one that's too big", async () => {
    const bot = makeBot();
    await bot.handleUpdate(msg(42, { document: { file_id: "d1", file_unique_id: "d1", mime_type: "image/png", file_size: 500 } }) as never);
    expect(calls.map((c) => c.images?.length)).toEqual([1]);
    await bot.handleUpdate(msg(42, { photo: photo("huge", 9 * 1024 * 1024) }) as never);
    expect(downloads).toHaveLength(1);
    expect(sent.at(-1)).toMatch(/over 5 MB/);
    // Not an image file: not handled here.
    await bot.handleUpdate(msg(42, { document: { file_id: "x", file_unique_id: "x", mime_type: "application/pdf" } }) as never);
    expect(calls).toHaveLength(1);
  });

  it("rejects a file that isn't really an image", async () => {
    const bot = makeBot(() => new Uint8Array(Buffer.from("this is plainly not an image file")));
    await bot.handleUpdate(msg(42, { photo: photo("fake") }) as never);
    expect(calls).toHaveLength(0);
    expect(sent.at(-1)).toMatch(/PNG, JPEG, WebP or GIF/);
  });

  it("an album becomes one turn (caption from whichever photo has it, at most 4 photos)", async () => {
    const bot = makeBot();
    for (let i = 0; i < 5; i++) {
      await bot.handleUpdate(msg(42, { media_group_id: "g1", photo: photo(`a${i}`), ...(i === 1 && { caption: "receipts from the trip" }) }) as never);
    }
    expect(calls).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toBe("receipts from the trip");
    expect(calls[0]!.images).toHaveLength(4);
    expect(downloads).toHaveLength(4);
    expect(sent.at(-1)).toBe("(I looked at the first 4 photos.)\n\nsaw 4");
  });

  it("ignores photos from anyone but the owner", async () => {
    const bot = makeBot();
    await bot.handleUpdate(msg(999, { photo: photo("p9"), caption: "hi" }) as never);
    expect(calls).toHaveLength(0);
    expect(downloads).toHaveLength(0);
  });
});

// ---------- WhatsApp ----------
describe("WhatsApp photos", () => {
  it("the owner's photo goes to the agent with its caption; strangers' are ignored", async () => {
    const config = await RuntimeConfig.load(new IntegrationStore(db, SECRET), {});
    await config.update("whatsapp", { enabled: "on", ownerNumber: OWNER });
    const rt = new WhatsAppRuntime({
      db,
      secret: SECRET,
      config,
      log,
      onText: async (text, meta) => (calls.push({ text, images: meta?.images }), "Got it."),
      loginLink: async () => "",
      buttons: { db, tz: async () => "Asia/Kolkata" },
      downloadImage: async () => (downloads.push("wa"), png()),
    });
    const sock = {
      user: { id: "447700900123:5@s.whatsapp.net" },
      sendMessage: async (_to: string, c: { text: string }) => (sent.push(c.text), undefined),
      readMessages: async () => {},
      sendPresenceUpdate: async () => {},
      signalRepository: { lidMapping: { getPNForLID: async () => null } },
    };
    Object.assign(rt, { sock, state: "open" });
    const handle = (from: string, imageMessage: Record<string, unknown>) =>
      (rt as unknown as { handle(s: unknown, m: unknown): Promise<void> }).handle(sock, { key: { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id: "x" }, message: { imageMessage } });
    await handle("447700900999", { caption: "hi", fileLength: 100 });
    expect(calls).toEqual([]);
    expect(downloads).toEqual([]);
    await handle(OWNER, { caption: "is this mould?", fileLength: 100, mimetype: "image/jpeg" });
    expect(calls).toEqual([{ text: "is this mould?", images: [{ mediaType: "image/png", data: PNG_1x1, width: 1, height: 1 }] }]);
    expect(sent.at(-1)).toBe("Got it.");
    await handle(OWNER, { fileLength: 6 * 1024 * 1024 });
    expect(downloads).toHaveLength(1);
    expect(sent.at(-1)).toMatch(/over 5 MB/);
  });
});

// ---------- Dashboard ----------
describe("POST /api/chat with images", () => {
  let cached: ReturnType<typeof createHttpApp> | undefined;
  // One app for the block: a turn lives in its app's registry.
  const app = () =>
    (cached ??= createHttpApp({
      db,
      env: { APP_SECRET: SECRET, PUBLIC_URL: "https://steward.example.com" },
      store: new IntegrationStore(db, SECRET),
      google: { clientId: "cid.apps.googleusercontent.com", clientSecret: "g", publicUrl: "https://steward.example.com" },
      log,
      chat: async (text, images) => (calls.push({ text, images }), `saw ${images?.length ?? 0}`),
      now: () => NOW,
    }));
  const cookie = () => `steward_session=${sign(SECRET, "owner", 60 * 60_000, NOW.getTime())}`;
  const post = (body: unknown) => app().request("/api/chat", { method: "POST", headers: { cookie: cookie(), "content-type": "application/json" }, body: JSON.stringify(body) });

  it("accepts base64 images (data URLs too) with or without text", async () => {
    const r = await post({ text: "", images: [{ data: `data:image/png;base64,${PNG_1x1}`, mediaType: "image/png" }, { data: PNG_1x1 }] });
    expect((await finishedTurn(app(), cookie(), r)).reply).toBe("saw 2");
    expect(calls[0]!.images?.map((i) => i.mediaType)).toEqual(["image/png", "image/png"]);
  });

  it("accepts multipart uploads", async () => {
    const form = new FormData();
    form.set("text", "what is this?");
    form.append("images", new File([png()], "a.png", { type: "image/png" }));
    const r = await app().request("/api/chat", { method: "POST", headers: { cookie: cookie() }, body: form });
    await finishedTurn(app(), cookie(), r);
    expect(calls[0]).toMatchObject({ text: "what is this?" });
    expect(calls[0]!.images).toHaveLength(1);
  });

  it("validates count, type, size and emptiness with friendly 400s", async () => {
    const one = { data: PNG_1x1 };
    const cases: Array<[unknown, RegExp]> = [
      [{ text: "x", images: [one, one, one, one, one] }, /up to 4 images/],
      [{ text: "x", images: [{ data: PNG_1x1, mediaType: "image/svg+xml" }] }, /PNG, JPEG, WebP or GIF/],
      [{ text: "x", images: [{ data: Buffer.from("not an image, just text bytes").toString("base64") }] }, /PNG, JPEG, WebP or GIF/],
      [{ text: "x", images: [{ data: "A".repeat(7 * 1024 * 1024) }] }, /over 5 MB/],
      [{ text: "   " }, /write a message or attach an image/],
    ];
    for (const [body, err] of cases) {
      const r = await post(body);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(err);
    }
    expect(calls).toHaveLength(0);
  });

  it("plain text still works, /help included", async () => {
    expect((await finishedTurn(app(), cookie(), await post({ text: "hi" }))).reply).toBe("saw 0");
    const help = (await (await post({ text: "/help photos" })).json()) as { reply: string };
    expect(help.reply).toMatch(/^Photos\n/);
  });
});

describe("help", () => {
  it("mentions photos", () => {
    expect(helpText("telegram")).toMatch(/photos work too/);
    expect(helpText("dashboard")).toMatch(/attach photos/);
    expect(helpText("whatsapp", "photo")).toMatch(/^Photos\n/);
  });
});
