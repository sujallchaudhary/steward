import { type DB, appendMessage, llmUsage, recordUsage, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { MockTranscriptionModelV4 } from "ai/test";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBot } from "../src/bot.ts";
import { type Transcriber, VoiceError, createTranscriber, transcribeVoice } from "../src/integrations/voice.ts";
import { RuntimeConfig } from "../src/config.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { WhatsAppRuntime } from "../src/whatsapp.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T10:00:00Z");
const OWNER = "919876543210";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(llmUsage);
});

const mockTranscriber = (text: string, seconds = 30): Transcriber => ({
  model: new MockTranscriptionModelV4({
    doGenerate: async () => ({ text, segments: [], language: "en", durationInSeconds: seconds, warnings: [], response: { timestamp: NOW, modelId: "whisper-test" } }),
  }),
  modelId: "whisper-test",
  label: "Test",
  pricePerMinute: 0.006,
});

describe("voice transcription", () => {
  it("transcribes inside the budget and records the cost per audio minute", async () => {
    const text = await transcribeVoice({ db, transcriber: mockTranscriber("remind me to call mom at six", 30), dailyBudgetUsd: 2, now: () => NOW }, new Uint8Array([1, 2, 3]), 30);
    expect(text).toBe("remind me to call mom at six");
    const [row] = await db.select().from(llmUsage);
    expect(row).toMatchObject({ route: "voice", model: "whisper-test" });
    expect(row!.costUsd).toBeCloseTo(0.003, 6);
  });

  it("explains why it can't listen: off, too long, budget spent, nothing heard", async () => {
    const deps = { db, dailyBudgetUsd: 2, now: () => NOW };
    await expect(transcribeVoice({ ...deps, transcriber: null }, new Uint8Array(1), 5)).rejects.toThrow(/Voice notes are off/);
    await expect(transcribeVoice({ ...deps, transcriber: mockTranscriber("x") }, new Uint8Array(1), 11 * 60)).rejects.toThrow(/up to 10/);
    await expect(transcribeVoice({ ...deps, transcriber: mockTranscriber("   ") }, new Uint8Array(1), 5)).rejects.toThrow(/couldn't make out/);
    await recordUsage(db, { route: "chat", model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 5 });
    await expect(transcribeVoice({ ...deps, transcriber: mockTranscriber("hi") }, new Uint8Array(1), 5)).rejects.toBeInstanceOf(VoiceError);
  });

  it("builds transcribers for each provider", () => {
    expect(createTranscriber({ provider: "off", pricePerMinute: 0 })).toBeNull();
    expect(createTranscriber({ provider: "groq", apiKey: "gsk_x", pricePerMinute: 0 })?.modelId).toBe("whisper-large-v3-turbo");
    expect(() => createTranscriber({ provider: "openai-compatible", pricePerMinute: 0 })).toThrow(/base URL/);
    expect(createTranscriber({ provider: "openai-compatible", baseUrl: "http://localhost:8000/v1", model: "Systran/faster-whisper-small", pricePerMinute: 0 })?.label).toMatch(/your transcription server/);
  });
});

describe("voice notes in chat", () => {
  it("Telegram: a voice note is transcribed, sent to the agent as a voice note, and the reply shows what was heard", async () => {
    const sent: string[] = [];
    const agent: string[] = [];
    const bot = createBot({
      token: "123456:TEST-TOKEN-xxxxxxxxxxxxxxxxxxxx",
      allowedChatId: 42,
      db,
      log: pino({ level: "silent" }),
      botInfo: { id: 1, is_bot: true, first_name: "S", username: "s_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false, can_manage_bots: false } as never,
      onText: async (t) => (agent.push(t), "Saved: call mom, today 18:00."),
      transcribe: async (_audio, seconds) => (seconds === 4 ? "remind me to call mom at six" : ""),
      download: async () => new Uint8Array([1, 2, 3]),
    });
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === "sendMessage") sent.push((payload as { text: string }).text);
      return { ok: true, result: method === "getFile" ? { file_id: "f", file_unique_id: "u", file_path: "voice/1.oga" } : true } as never;
    });
    await bot.handleUpdate({
      update_id: 1,
      message: { message_id: 5, date: 0, chat: { id: 42, type: "private", first_name: "U" }, from: { id: 42, is_bot: false, first_name: "U" }, voice: { file_id: "f", file_unique_id: "u", duration: 4, mime_type: "audio/ogg" } },
    } as never);
    expect(agent).toEqual(["[voice note] remind me to call mom at six"]);
    expect(sent.at(-1)).toBe("🎙️ “remind me to call mom at six”\n\nSaved: call mom, today 18:00.");
  });

  it("WhatsApp: the owner's voice note goes to the agent; strangers' are ignored", async () => {
    const config = await RuntimeConfig.load(new IntegrationStore(db, "v".repeat(40)), {});
    await config.update("whatsapp", { enabled: "on", ownerNumber: OWNER });
    const sent: string[] = [];
    const agent: string[] = [];
    const rt = new WhatsAppRuntime({
      db,
      secret: "v".repeat(40),
      config,
      log: pino({ level: "silent" }),
      onText: async (t) => (agent.push(t), "On it."),
      loginLink: async () => "",
      buttons: { db, tz: async () => "Asia/Kolkata" },
      transcribe: async () => "buy milk on the way home",
      downloadAudio: async () => new Uint8Array([9]),
    });
    const sock = {
      user: { id: "447700900123:5@s.whatsapp.net" },
      sendMessage: async (_to: string, c: { text: string }) => (sent.push(c.text), undefined),
      readMessages: async () => {},
      sendPresenceUpdate: async () => {},
      signalRepository: { lidMapping: { getPNForLID: async () => null } },
    };
    Object.assign(rt, { sock, state: "open" });
    const handle = (from: string) =>
      (rt as unknown as { handle(s: unknown, m: unknown): Promise<void> }).handle(sock, { key: { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id: "x" }, message: { audioMessage: { seconds: 3, ptt: true } } });
    await handle("447700900999");
    expect(agent).toEqual([]);
    await handle(OWNER);
    expect(agent).toEqual(["[voice note] buy milk on the way home"]);
    expect(sent.at(-1)).toBe("🎙️ “buy milk on the way home”\n\nOn it.");
    void appendMessage;
  });
});
