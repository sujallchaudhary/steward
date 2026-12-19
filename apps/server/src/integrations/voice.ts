/**
 * Voice notes: speech → text. Models and prices live in the catalog
 * (packages/brain/src/catalog/transcription.ts).
 * - OpenAI, Groq and your own server (Speaches, LocalAI…) speak OpenAI's /audio/transcriptions and go
 *   through the Vercel AI SDK's transcription API (@ai-sdk/openai; a local server keeps audio offline).
 * - Deepgram, ElevenLabs, Mistral, Gemini and AssemblyAI use small clients for their fixed public
 *   APIs (no extra SDK dependencies; same pattern as Voyage, Exa and Firecrawl).
 * Audio is never stored: only the transcript enters the conversation.
 */
import { createOpenAI } from "@ai-sdk/openai";
import { TRANSCRIPTION_PROVIDERS, type TranscriptionProviderId, transcriptionModel, transcriptionProvider } from "@steward/brain";
import { type DB, getProfile, localDate, localToDate, recordUsage, spendSince } from "@steward/core";
import { type TranscriptionModel, transcribe } from "ai";
import { type KeySource, type ResolvedAuth, noKeySource, resolveAuth } from "./key-source.ts";

export type VoiceProvider = "off" | TranscriptionProviderId;
export const VOICE_PROVIDER_IDS = ["off", ...TRANSCRIPTION_PROVIDERS.map((p) => p.id)] as const;
export const MAX_VOICE_SECONDS = 10 * 60;
export const MAX_VOICE_BYTES = 20 * 1024 * 1024;

export interface TranscriptResult {
  text: string;
  durationInSeconds?: number;
}

export interface Transcriber {
  /** AI SDK model (OpenAI, Groq, your own server). */
  model?: TranscriptionModel;
  /** A fixed-URL client (Deepgram, ElevenLabs, Mistral, Gemini, AssemblyAI). */
  run?: (audio: Uint8Array, mediaType: string) => Promise<TranscriptResult>;
  /** Provider options for the AI SDK call (language). */
  providerOptions?: Record<string, Record<string, string | string[]>>;
  provider?: TranscriptionProviderId;
  modelId: string;
  label: string;
  language?: string;
  pricePerMinute: number;
  minBilledSeconds?: number;
  keyFrom?: ResolvedAuth["keyFrom"];
}

/** The `voice` section, resolved. Per-provider keys; `apiKey` is the older shared key (OpenAI, Groq, your server). */
export interface VoiceConfig {
  provider: VoiceProvider;
  apiKey?: string;
  keys?: Partial<Record<TranscriptionProviderId, string>>;
  baseUrl?: string;
  model?: string;
  language?: string;
  /** Overrides the catalog price; required for models outside the catalog to be costed. */
  pricePerMinute?: number;
}

type FetchFn = typeof fetch;

/** The audio's media type, from its first bytes (Telegram and WhatsApp send OGG/Opus). */
export function sniffAudio(audio: Uint8Array): { mediaType: string; ext: string } {
  const b = audio;
  const ascii = (from: number, n: number) => String.fromCharCode(...b.slice(from, from + n));
  if (ascii(0, 4) === "OggS") return { mediaType: "audio/ogg", ext: "ogg" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return { mediaType: "audio/wav", ext: "wav" };
  if (ascii(0, 4) === "fLaC") return { mediaType: "audio/flac", ext: "flac" };
  if (ascii(4, 4) === "ftyp") return { mediaType: "audio/mp4", ext: "m4a" };
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { mediaType: "audio/webm", ext: "webm" };
  if (ascii(0, 3) === "ID3" || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0)) return { mediaType: "audio/mpeg", ext: "mp3" };
  return { mediaType: "audio/ogg", ext: "ogg" };
}

async function check(res: Response, who: string): Promise<Response> {
  if (!res.ok) throw new Error(`${who} ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return res;
}

const file = (audio: Uint8Array, mediaType: string, ext: string) => new File([new Blob([audio as Uint8Array<ArrayBuffer>], { type: mediaType })], `voice.${ext}`, { type: mediaType });
const TIMEOUT = () => AbortSignal.timeout(120_000);

function deepgram(f: FetchFn, key: string, modelId: string, language?: string) {
  return async (audio: Uint8Array, mediaType: string): Promise<TranscriptResult> => {
    const q = new URLSearchParams({ model: modelId, smart_format: "true", ...(language ? { language } : { detect_language: "true" }) });
    const res = await check(await f(`https://api.deepgram.com/v1/listen?${q}`, { method: "POST", headers: { authorization: `Token ${key}`, "content-type": mediaType }, body: audio as Uint8Array<ArrayBuffer>, signal: TIMEOUT() }), "Deepgram");
    const data = (await res.json()) as { metadata?: { duration?: number }; results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> } };
    return { text: data.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "", durationInSeconds: data.metadata?.duration };
  };
}

function elevenlabs(f: FetchFn, key: string, modelId: string, language?: string) {
  return async (audio: Uint8Array, mediaType: string): Promise<TranscriptResult> => {
    const form = new FormData();
    form.append("model_id", modelId);
    form.append("file", file(audio, mediaType, sniffAudio(audio).ext));
    if (language) form.append("language_code", language);
    const res = await check(await f("https://api.elevenlabs.io/v1/speech-to-text", { method: "POST", headers: { "xi-api-key": key }, body: form, signal: TIMEOUT() }), "ElevenLabs");
    const data = (await res.json()) as { text?: string; audio_duration_secs?: number };
    return { text: data.text ?? "", durationInSeconds: data.audio_duration_secs };
  };
}

function mistral(f: FetchFn, key: string, modelId: string, language?: string) {
  return async (audio: Uint8Array, mediaType: string): Promise<TranscriptResult> => {
    const form = new FormData();
    form.append("model", modelId);
    form.append("file", file(audio, mediaType, sniffAudio(audio).ext));
    if (language) form.append("language", language);
    const res = await check(await f("https://api.mistral.ai/v1/audio/transcriptions", { method: "POST", headers: { authorization: `Bearer ${key}` }, body: form, signal: TIMEOUT() }), "Mistral");
    const data = (await res.json()) as { text?: string; usage?: { prompt_audio_seconds?: number } };
    return { text: data.text ?? "", durationInSeconds: data.usage?.prompt_audio_seconds };
  };
}

/** Gemini hears audio through generateContent (32 audio tokens per second). */
export const GEMINI_TRANSCRIBE_PROMPT =
  "Transcribe this voice note verbatim in its original language. Reply with the transcript only: no quotes, labels or commentary. If there is no speech, reply with nothing.";
function gemini(f: FetchFn, key: string, modelId: string, language?: string) {
  return async (audio: Uint8Array, mediaType: string): Promise<TranscriptResult> => {
    const prompt = language ? `${GEMINI_TRANSCRIBE_PROMPT} The speaker uses language code "${language}".` : GEMINI_TRANSCRIBE_PROMPT;
    const body = { contents: [{ role: "user", parts: [{ text: prompt }, { inlineData: { mimeType: mediaType, data: Buffer.from(audio).toString("base64") } }] }], generationConfig: { temperature: 0 } };
    const res = await check(
      await f(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(body),
        signal: TIMEOUT(),
      }),
      "Gemini",
    );
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokensDetails?: Array<{ modality?: string; tokenCount?: number }> };
    };
    const audioTokens = data.usageMetadata?.promptTokensDetails?.find((d) => d.modality === "AUDIO")?.tokenCount;
    const text = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("");
    return { text, durationInSeconds: audioTokens ? audioTokens / 32 : undefined };
  };
}

function assemblyai(f: FetchFn, key: string, modelId: string, language: string | undefined, sleep: (ms: number) => Promise<void>) {
  const base = "https://api.assemblyai.com/v2";
  return async (audio: Uint8Array): Promise<TranscriptResult> => {
    const up = (await (await check(await f(`${base}/upload`, { method: "POST", headers: { authorization: key, "content-type": "application/octet-stream" }, body: audio as Uint8Array<ArrayBuffer>, signal: TIMEOUT() }), "AssemblyAI")).json()) as { upload_url: string };
    const job = (await (
      await check(
        await f(`${base}/transcript`, {
          method: "POST",
          headers: { authorization: key, "content-type": "application/json" },
          body: JSON.stringify({ audio_url: up.upload_url, speech_models: [modelId], ...(language ? { language_code: language } : { language_detection: true }) }),
          signal: TIMEOUT(),
        }),
        "AssemblyAI",
      )
    ).json()) as { id: string };
    // Voice notes are short: processing takes seconds. Give up after ~2 minutes.
    for (let i = 0; i < 120; i++) {
      const t = (await (await check(await f(`${base}/transcript/${encodeURIComponent(job.id)}`, { headers: { authorization: key }, signal: TIMEOUT() }), "AssemblyAI")).json()) as {
        status: string;
        text?: string | null;
        audio_duration?: number | null;
        error?: string;
      };
      if (t.status === "completed") return { text: t.text ?? "", durationInSeconds: t.audio_duration ?? undefined };
      if (t.status === "error") throw new Error(`AssemblyAI: ${t.error ?? "transcription failed"}`);
      await sleep(1000);
    }
    throw new Error("AssemblyAI took too long");
  };
}

/**
 * Build the transcriber for the current settings. Keys: the provider's own key field (OpenAI, Groq
 * and your own server also accept the older shared `apiKey`), then the KeySource (a model
 * connection's key). OpenAI's client also reads OPENAI_API_KEY from the environment.
 */
export async function createTranscriber(cfg: VoiceConfig, opts: { keySource?: KeySource; fetch?: FetchFn; sleep?: (ms: number) => Promise<void> } = {}): Promise<Transcriber | null> {
  if (cfg.provider === "off") return null;
  const provider = transcriptionProvider(cfg.provider);
  if (!provider) throw new Error(`Unknown voice provider ${cfg.provider}`);
  const p = provider.id;
  if (p === "openai-compatible" && !cfg.baseUrl) throw new Error("Voice notes: enter the transcription server's base URL");
  const modelId = cfg.model?.trim() || provider.defaultModel;
  const info = transcriptionModel(p, modelId);
  const legacy = p === "openai" || p === "groq" || p === "openai-compatible" ? cfg.apiKey : undefined;
  const auth = await resolveAuth(p, { apiKey: cfg.keys?.[p] ?? legacy }, opts.keySource ?? noKeySource);
  const f = opts.fetch ?? fetch;
  const base: Omit<Transcriber, "label"> = {
    provider: p,
    modelId,
    language: cfg.language,
    pricePerMinute: cfg.pricePerMinute ?? info?.pricePerMinute ?? 0,
    minBilledSeconds: info?.minBilledSeconds,
    keyFrom: auth.keyFrom,
  };

  if (p === "openai" || p === "groq" || p === "openai-compatible") {
    const baseURL = p === "groq" ? "https://api.groq.com/openai/v1" : p === "openai-compatible" ? cfg.baseUrl : undefined;
    // Local servers usually don't check the key, but the client requires one.
    const apiKey = auth.apiKey ?? (p === "openai-compatible" ? "local" : undefined);
    if (p === "groq" && !apiKey) throw new Error("Add your Groq API key, or connect Groq as a model provider");
    const openai = createOpenAI({ ...(apiKey && { apiKey }), ...(baseURL && { baseURL }), ...(opts.fetch && { fetch: opts.fetch }) });
    // gpt-transcribe takes `languages` (a list); the others `language`.
    const lang: Record<string, string | string[]> | undefined = cfg.language ? (modelId.startsWith("gpt-transcribe") ? { languages: [cfg.language] } : { language: cfg.language }) : undefined;
    const providerOptions = lang ? { openai: lang } : undefined;
    const label = p === "openai" ? "OpenAI" : p === "groq" ? "Groq" : "your transcription server";
    return { ...base, model: openai.transcription(modelId), ...(providerOptions && { providerOptions }), label };
  }

  if (!auth.apiKey) throw new Error(`Add your ${provider.label} API key, or connect ${provider.label} as a model provider`);
  const key = auth.apiKey;
  const run =
    p === "deepgram"
      ? deepgram(f, key, modelId, cfg.language)
      : p === "elevenlabs"
        ? elevenlabs(f, key, modelId, cfg.language)
        : p === "mistral"
          ? mistral(f, key, modelId, cfg.language)
          : p === "google"
            ? gemini(f, key, modelId, cfg.language)
            : assemblyai(f, key, modelId, cfg.language, opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
  return { ...base, run, label: provider.label };
}

export class VoiceError extends Error {}

/**
 * Transcribe one voice note inside the daily budget, recording its cost. Throws VoiceError with a
 * message fit to show the user.
 */
export async function transcribeVoice(
  deps: { db: DB; transcriber: Transcriber | null; dailyBudgetUsd: number; now?: () => Date },
  audio: Uint8Array,
  seconds: number,
): Promise<string> {
  const t = deps.transcriber;
  if (!t) throw new VoiceError("Voice notes are off. Turn them on in the dashboard: Connectors → Voice notes.");
  if (seconds > MAX_VOICE_SECONDS) throw new VoiceError(`That voice note is ${Math.round(seconds / 60)} minutes; I can take up to ${MAX_VOICE_SECONDS / 60}. Could you send a shorter one?`);
  if (audio.byteLength > MAX_VOICE_BYTES) throw new VoiceError("That recording is too large for me. Could you send a shorter one?");
  const now = (deps.now ?? (() => new Date()))();
  const tz = (await getProfile(deps.db)).timezone;
  if ((await spendSince(deps.db, localToDate(localDate(now, tz), "00:00", tz))) >= deps.dailyBudgetUsd) {
    throw new VoiceError("I've hit today's AI budget, so I can't listen to voice notes until tomorrow. Typing still works for shortcuts.");
  }
  let text: string;
  let duration = seconds;
  try {
    if (t.run) {
      const r = await t.run(audio, sniffAudio(audio).mediaType);
      text = r.text.trim();
      duration = r.durationInSeconds ?? seconds;
    } else if (t.model) {
      const r = await transcribe({ model: t.model, audio, ...(t.providerOptions && { providerOptions: t.providerOptions }) });
      text = r.text.trim();
      duration = r.durationInSeconds ?? seconds;
    } else {
      throw new Error("no transcription client");
    }
  } catch (err) {
    throw new VoiceError(`I couldn't transcribe that (${t.label}: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}). Try again, or type it.`);
  }
  await recordUsage(deps.db, {
    route: "voice",
    model: t.modelId,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: (Math.max(duration, t.minBilledSeconds ?? 0) / 60) * t.pricePerMinute,
  });
  if (!text) throw new VoiceError("I couldn't make out any words in that one. Could you try again?");
  return text;
}

/** How a transcript enters the conversation (the agent knows it may contain mishearings). */
export const voiceText = (transcript: string) => `[voice note] ${transcript}`;
/** The line that opens Steward's reply, so the user can check what was heard. */
export const heardLine = (transcript: string) => `🎙️ “${transcript.length > 220 ? `${transcript.slice(0, 220)}…` : transcript}”`;
