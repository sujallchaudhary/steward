import { type DB, appendMessage, llmUsage, recordUsage, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { MockTranscriptionModelV4 } from "ai/test";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBot } from "../src/bot.ts";
import { type Transcriber, VoiceError, createTranscriber, sniffAudio, transcribeVoice } from "../src/integrations/voice.ts";
import type { KeySource } from "../src/integrations/key-source.ts";
import { voiceConfigFrom } from "../src/ai-models.ts";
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

  it("builds transcribers for each provider", async () => {
    expect(await createTranscriber({ provider: "off" })).toBeNull();
    expect((await createTranscriber({ provider: "groq", apiKey: "gsk_x" }))?.modelId).toBe("whisper-large-v3-turbo");
    await expect(createTranscriber({ provider: "openai-compatible" })).rejects.toThrow(/base URL/);
    expect((await createTranscriber({ provider: "openai-compatible", baseUrl: "http://localhost:8000/v1", model: "Systran/faster-whisper-small" }))?.label).toMatch(/your transcription server/);
    // OpenAI's default moved to gpt-transcribe (whisper-1 shuts down 2027-02-26); a saved whisper-1 keeps working.
    expect(await createTranscriber({ provider: "openai", apiKey: "sk" })).toMatchObject({ modelId: "gpt-transcribe", pricePerMinute: 0.0045, keyFrom: "own" });
    expect(await createTranscriber({ provider: "openai", apiKey: "sk", model: "whisper-1", pricePerMinute: 0.006 })).toMatchObject({ modelId: "whisper-1", pricePerMinute: 0.006 });
    await expect(createTranscriber({ provider: "deepgram" })).rejects.toThrow(/Add your Deepgram API key/);
  });
});

/** A fake transcription API that records each request and answers per URL. */
function fakeStt(answer: (url: string, init: RequestInit) => unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch: typeof globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = url instanceof Request ? url.url : String(url);
    calls.push({ url: u, init: init ?? {} });
    return new Response(JSON.stringify(answer(u, init ?? {})), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0]);
const header = (init: RequestInit, name: string) => new Headers(init.headers).get(name);
const run = (t: Transcriber | null, seconds = 30) => transcribeVoice({ db, transcriber: t, dailyBudgetUsd: 2, now: () => NOW }, OGG, seconds);

describe("transcription providers", () => {
  it("sniffs the audio type (voice notes are OGG/Opus)", () => {
    expect(sniffAudio(OGG)).toEqual({ mediaType: "audio/ogg", ext: "ogg" });
    expect(sniffAudio(new Uint8Array([0x49, 0x44, 0x33, 4]))).toEqual({ mediaType: "audio/mpeg", ext: "mp3" });
    expect(sniffAudio(new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]))).toEqual({ mediaType: "audio/mp4", ext: "m4a" });
  });

  it("OpenAI through the AI SDK: model and languages[] for gpt-transcribe, own key in the header", async () => {
    const api = fakeStt(() => ({ text: "buy milk" }));
    const t = await createTranscriber({ provider: "openai", apiKey: "sk-own", language: "en" }, { fetch: api.fetch });
    expect(await run(t)).toBe("buy milk");
    const { url, init } = api.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(header(init, "authorization")).toBe("Bearer sk-own");
    const form = init.body as FormData;
    expect(form.get("model")).toBe("gpt-transcribe");
    expect(form.getAll("languages[]")).toEqual(["en"]);
    const [row] = await db.select().from(llmUsage);
    expect(row).toMatchObject({ route: "voice", model: "gpt-transcribe" });
    expect(row!.costUsd).toBeCloseTo(0.00225, 8); // catalog price, 30 s
  });

  it("Groq: OpenAI-style endpoint, billed at least 10 seconds", async () => {
    const api = fakeStt(() => ({ text: "hi" }));
    const t = await createTranscriber({ provider: "groq", apiKey: "gsk", language: "hi" }, { fetch: api.fetch });
    await run(t, 3);
    expect(api.calls[0]!.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect((api.calls[0]!.init.body as FormData).get("language")).toBe("hi");
    const [row] = await db.select().from(llmUsage);
    expect(row!.costUsd).toBeCloseTo((10 / 60) * (0.04 / 60), 10);
  });

  it("Deepgram: raw audio, Token auth, model and language in the query; duration from metadata", async () => {
    const api = fakeStt(() => ({ metadata: { duration: 12 }, results: { channels: [{ alternatives: [{ transcript: "call the bank" }] }] } }));
    const t = await createTranscriber({ provider: "deepgram", keys: { deepgram: "dg-key" }, language: "en" }, { fetch: api.fetch });
    expect(await run(t, 99)).toBe("call the bank");
    const { url, init } = api.calls[0]!;
    expect(url).toBe("https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&language=en");
    expect(header(init, "authorization")).toBe("Token dg-key");
    expect(header(init, "content-type")).toBe("audio/ogg");
    expect(init.body).toBe(OGG);
    const [row] = await db.select().from(llmUsage);
    expect(row!.costUsd).toBeCloseTo((12 / 60) * 0.0043, 10); // provider's duration, not the chat app's
  });

  it("ElevenLabs and Mistral: multipart uploads with their own field names", async () => {
    const el = fakeStt(() => ({ text: "one", audio_duration_secs: 4 }));
    await run(await createTranscriber({ provider: "elevenlabs", keys: { elevenlabs: "xi" }, language: "en" }, { fetch: el.fetch }));
    expect(el.calls[0]!.url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
    expect(header(el.calls[0]!.init, "xi-api-key")).toBe("xi");
    const f1 = el.calls[0]!.init.body as FormData;
    expect([f1.get("model_id"), f1.get("language_code"), (f1.get("file") as File).name]).toEqual(["scribe_v3", "en", "voice.ogg"]);

    const mi = fakeStt(() => ({ text: "two", usage: { prompt_audio_seconds: 5 } }));
    await run(await createTranscriber({ provider: "mistral", keys: { mistral: "ms" } }, { fetch: mi.fetch }));
    expect(mi.calls[0]!.url).toBe("https://api.mistral.ai/v1/audio/transcriptions");
    expect(header(mi.calls[0]!.init, "authorization")).toBe("Bearer ms");
    expect((mi.calls[0]!.init.body as FormData).get("model")).toBe("voxtral-mini-transcribe-3");
  });

  it("Gemini: audio inline in generateContent; duration from audio tokens (32/s)", async () => {
    const api = fakeStt(() => ({ candidates: [{ content: { parts: [{ text: "pick up the kids" }] } }], usageMetadata: { promptTokensDetails: [{ modality: "AUDIO", tokenCount: 640 }] } }));
    const t = await createTranscriber({ provider: "google", keys: { google: "AIza" } }, { fetch: api.fetch });
    expect(await run(t)).toBe("pick up the kids");
    const { url, init } = api.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
    expect(header(init, "x-goog-api-key")).toBe("AIza");
    const body = JSON.parse(String(init.body)) as { contents: Array<{ parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> }> };
    expect(body.contents[0]!.parts[1]!.inlineData).toEqual({ mimeType: "audio/ogg", data: Buffer.from(OGG).toString("base64") });
    const [row] = await db.select().from(llmUsage);
    expect(row!.costUsd).toBeCloseTo((20 / 60) * 0.001, 10);
  });

  it("AssemblyAI: upload, create the transcript, poll until done", async () => {
    let polls = 0;
    const api = fakeStt((url) =>
      url.endsWith("/upload") ? { upload_url: "https://cdn.assemblyai.com/u/1" } : url.endsWith("/transcript") ? { id: "t1" } : ++polls < 2 ? { status: "processing" } : { status: "completed", text: "done", audio_duration: 8 },
    );
    const t = await createTranscriber({ provider: "assemblyai", keys: { assemblyai: "aai" } }, { fetch: api.fetch, sleep: async () => {} });
    expect(await run(t)).toBe("done");
    expect(api.calls.map((c) => c.url)).toEqual([
      "https://api.assemblyai.com/v2/upload",
      "https://api.assemblyai.com/v2/transcript",
      "https://api.assemblyai.com/v2/transcript/t1",
      "https://api.assemblyai.com/v2/transcript/t1",
    ]);
    expect(header(api.calls[0]!.init, "authorization")).toBe("aai");
    expect(JSON.parse(String(api.calls[1]!.init.body))).toEqual({ audio_url: "https://cdn.assemblyai.com/u/1", speech_models: ["universal-2"], language_detection: true });
  });

  it("keys: the provider's own key, then the older shared key, then the model connection's key", async () => {
    const keySource: KeySource = async (p) => ({ apiKey: `${p}-conn` });
    expect((await createTranscriber({ provider: "deepgram", keys: { deepgram: "own" } }, { keySource }))?.keyFrom).toBe("own");
    expect((await createTranscriber({ provider: "deepgram" }, { keySource }))?.keyFrom).toBe("connection");
    expect((await createTranscriber({ provider: "openai", apiKey: "legacy" }, { keySource }))?.keyFrom).toBe("own");
    const api = fakeStt(() => ({ text: "ok" }));
    await run(await createTranscriber({ provider: "groq" }, { keySource, fetch: api.fetch }));
    expect(header(api.calls[0]!.init, "authorization")).toBe("Bearer groq-conn");
  });

  it("existing voice settings keep working (OpenAI key in the shared field, saved price)", async () => {
    const cfg = await RuntimeConfig.load(new IntegrationStore(db, "v".repeat(40)), {});
    await cfg.update("voice", { provider: "openai", apiKey: "sk-legacy", model: "whisper-1", pricePerMinute: 0.006 });
    const t = await createTranscriber(voiceConfigFrom(cfg));
    expect(t).toMatchObject({ modelId: "whisper-1", pricePerMinute: 0.006, keyFrom: "own" });
    await cfg.update("voice", { provider: "deepgram" }); // a model for another provider is dropped
    expect(cfg.get("voice").model).toBeUndefined();
    await cfg.update("voice", { provider: "off", apiKey: null, pricePerMinute: null });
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
