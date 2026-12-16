/**
 * Voice notes: speech → text through the Vercel AI SDK's transcription API.
 * OpenAI, Groq and local servers (Speaches, whisper.cpp…) all speak OpenAI's
 * /audio/transcriptions, so one client covers them; a local server keeps audio offline.
 * Audio is never stored: only the transcript enters the conversation.
 */
import { createOpenAI } from "@ai-sdk/openai";
import { type DB, getProfile, localDate, localToDate, recordUsage, spendSince } from "@steward/core";
import { type TranscriptionModel, transcribe } from "ai";

export type VoiceProvider = "off" | "openai" | "groq" | "openai-compatible";
export const MAX_VOICE_SECONDS = 10 * 60;
export const MAX_VOICE_BYTES = 20 * 1024 * 1024;

export interface Transcriber {
  model: TranscriptionModel;
  modelId: string;
  label: string;
  language?: string;
  pricePerMinute: number;
}

const DEFAULT_MODEL: Record<Exclude<VoiceProvider, "off">, string> = {
  openai: "whisper-1",
  groq: "whisper-large-v3-turbo",
  "openai-compatible": "whisper-1",
};

export function createTranscriber(cfg: {
  provider: VoiceProvider;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  language?: string;
  pricePerMinute: number;
}): Transcriber | null {
  if (cfg.provider === "off") return null;
  const baseURL = cfg.provider === "groq" ? "https://api.groq.com/openai/v1" : cfg.provider === "openai-compatible" ? cfg.baseUrl : undefined;
  if (cfg.provider === "openai-compatible" && !baseURL) throw new Error("Voice notes: enter the transcription server's base URL");
  // Local servers usually don't check the key, but the client requires one.
  const apiKey = cfg.apiKey ?? (cfg.provider === "openai-compatible" ? "local" : undefined);
  const openai = createOpenAI({ ...(apiKey && { apiKey }), ...(baseURL && { baseURL }) });
  const modelId = cfg.model || DEFAULT_MODEL[cfg.provider];
  const label = cfg.provider === "openai" ? "OpenAI" : cfg.provider === "groq" ? "Groq" : "your transcription server";
  return { model: openai.transcription(modelId), modelId, label, language: cfg.language, pricePerMinute: cfg.pricePerMinute };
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
    const r = await transcribe({ model: t.model, audio, ...(t.language && { providerOptions: { openai: { language: t.language } } }) });
    text = r.text.trim();
    duration = r.durationInSeconds ?? seconds;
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
    costUsd: (duration / 60) * t.pricePerMinute,
  });
  if (!text) throw new VoiceError("I couldn't make out any words in that one. Could you try again?");
  return text;
}

/** How a transcript enters the conversation (the agent knows it may contain mishearings). */
export const voiceText = (transcript: string) => `[voice note] ${transcript}`;
/** The line that opens Steward's reply, so the user can check what was heard. */
export const heardLine = (transcript: string) => `🎙️ “${transcript.length > 220 ? `${transcript.slice(0, 220)}…` : transcript}”`;
