/**
 * Speech-to-text models for voice notes: every provider and model Steward knows, priced per audio
 * minute, so the user only picks one and adds a key (or reuses a model connection's key).
 *
 * Prices and ids were checked against the providers' pricing pages and API docs on 2026-12-20
 * (pre-recorded / file transcription, pay-as-you-go). Several 2025 ids were deprecated in 2026:
 * OpenAI's whisper-1 and gpt-4o-*-transcribe shut down on 2027-02-26, ElevenLabs scribe_v1 is
 * deprecated, Groq dropped distil-whisper. Update this table, not the code, when prices move.
 */

export type TranscriptionProviderId = "openai" | "groq" | "deepgram" | "elevenlabs" | "mistral" | "google" | "assemblyai" | "openai-compatible";

export interface TranscriptionProviderInfo {
  id: TranscriptionProviderId;
  label: string;
  privacy: string;
  needsKey: boolean;
  keyUrl?: string;
  defaultModel: string;
  needsBaseUrl?: boolean;
  openModelList?: boolean;
  freeTier?: string;
}

export interface TranscriptionModelInfo {
  provider: TranscriptionProviderId;
  id: string;
  label: string;
  /** USD per audio minute (an estimate from token prices for Gemini). 0 = local. */
  pricePerMinute: number;
  /** Seconds billed at least per request (Groq bills 10 s minimum). */
  minBilledSeconds?: number;
  recommended?: boolean;
  /** Still served, but the provider has announced its end. */
  deprecated?: string;
  notes?: string;
}

export const TRANSCRIPTION_PROVIDERS: TranscriptionProviderInfo[] = [
  { id: "openai", label: "OpenAI", privacy: "Audio is sent to OpenAI.", needsKey: true, keyUrl: "https://platform.openai.com/api-keys", defaultModel: "gpt-transcribe" },
  { id: "groq", label: "Groq", privacy: "Audio is sent to Groq.", needsKey: true, keyUrl: "https://console.groq.com/keys", defaultModel: "whisper-large-v3-turbo", freeTier: "Free tier with rate limits" },
  { id: "deepgram", label: "Deepgram", privacy: "Audio is sent to Deepgram.", needsKey: true, keyUrl: "https://console.deepgram.com", defaultModel: "nova-3", freeTier: "$200 free credit" },
  { id: "elevenlabs", label: "ElevenLabs", privacy: "Audio is sent to ElevenLabs.", needsKey: true, keyUrl: "https://elevenlabs.io/app/settings/api-keys", defaultModel: "scribe_v3", freeTier: "Free plan includes some transcription hours" },
  { id: "mistral", label: "Mistral AI (Voxtral)", privacy: "Audio is sent to Mistral AI.", needsKey: true, keyUrl: "https://console.mistral.ai/api-keys", defaultModel: "voxtral-mini-transcribe-3" },
  { id: "google", label: "Google Gemini", privacy: "Audio is sent to Google (Gemini API).", needsKey: true, keyUrl: "https://aistudio.google.com/apikey", defaultModel: "gemini-3.5-flash-lite", freeTier: "Free tier with rate limits (Google may use free-tier data to improve its products)" },
  { id: "assemblyai", label: "AssemblyAI", privacy: "Audio is uploaded to AssemblyAI.", needsKey: true, keyUrl: "https://www.assemblyai.com/app/api-keys", defaultModel: "universal-2", freeTier: "$50 free credit" },
  { id: "openai-compatible", label: "Your own server (Speaches, LocalAI, whisper.cpp…)", privacy: "Audio stays on your machines.", needsKey: false, needsBaseUrl: true, defaultModel: "whisper-1", openModelList: true },
];

const OPENAI_END = "2027-02-26";

export const TRANSCRIPTION_MODELS: TranscriptionModelInfo[] = [
  // OpenAI (developers.openai.com/api/docs/pricing)
  { provider: "openai", id: "gpt-transcribe", label: "GPT Transcribe", pricePerMinute: 0.0045, recommended: true, notes: "Current OpenAI model; most accurate." },
  { provider: "openai", id: "gpt-4o-mini-transcribe", label: "GPT-4o mini Transcribe", pricePerMinute: 0.003, deprecated: OPENAI_END },
  { provider: "openai", id: "gpt-4o-transcribe", label: "GPT-4o Transcribe", pricePerMinute: 0.006, deprecated: OPENAI_END },
  { provider: "openai", id: "whisper-1", label: "Whisper", pricePerMinute: 0.006, deprecated: OPENAI_END, notes: "Steward's earlier default." },

  // Groq (console.groq.com/docs/speech-to-text): $0.04/h turbo, $0.111/h large-v3, 10 s minimum.
  { provider: "groq", id: "whisper-large-v3-turbo", label: "Whisper Large v3 Turbo", pricePerMinute: 0.04 / 60, minBilledSeconds: 10, recommended: true, notes: "Fastest and cheapest hosted option." },
  { provider: "groq", id: "whisper-large-v3", label: "Whisper Large v3", pricePerMinute: 0.111 / 60, minBilledSeconds: 10, notes: "A little more accurate." },

  // Deepgram (deepgram.com/pricing, pay-as-you-go pre-recorded)
  { provider: "deepgram", id: "nova-3", label: "Nova-3", pricePerMinute: 0.0043, recommended: true, notes: "Set a language for best results; $0.0052/min when auto-detecting (multilingual)." },

  // ElevenLabs (elevenlabs.io/pricing/api): $0.20/h, billed per second.
  { provider: "elevenlabs", id: "scribe_v3", label: "Scribe v3", pricePerMinute: 0.2 / 60, recommended: true },
  { provider: "elevenlabs", id: "scribe_v2", label: "Scribe v2", pricePerMinute: 0.2 / 60 },

  // Mistral (docs.mistral.ai/inference/pricing)
  { provider: "mistral", id: "voxtral-mini-transcribe-3", label: "Voxtral Mini Transcribe", pricePerMinute: 0.0035, recommended: true },
  { provider: "mistral", id: "voxtral-small-transcribe-3", label: "Voxtral Small Transcribe", pricePerMinute: 0.004 },

  // Google Gemini (aistudio.google.com/docs/pricing): audio is 32 tokens/s; estimate = audio input + ~175 output tokens per minute.
  { provider: "google", id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite", pricePerMinute: 0.001, recommended: true, notes: "Estimate from token prices ($0.30/1M audio in)." },
  { provider: "google", id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", pricePerMinute: 0.0042, notes: "Estimate at the 2027 price ($1.50/1M audio in)." },

  // AssemblyAI (assemblyai.com/pricing)
  { provider: "assemblyai", id: "universal-2", label: "Universal-2", pricePerMinute: 0.15 / 60, recommended: true, notes: "99 languages. Upload, then a few seconds of processing." },
  { provider: "assemblyai", id: "assemblyai-stt-3-7", label: "STT 3.7", pricePerMinute: 0.21 / 60, notes: "Flagship; 32 languages." },

  // Your own server: no charge. Common ids.
  { provider: "openai-compatible", id: "whisper-1", label: "whisper-1 (LocalAI default name)", pricePerMinute: 0 },
  { provider: "openai-compatible", id: "Systran/faster-whisper-small", label: "faster-whisper small (Speaches)", pricePerMinute: 0 },
  { provider: "openai-compatible", id: "Systran/faster-distil-whisper-large-v3", label: "faster-distil-whisper large v3 (Speaches)", pricePerMinute: 0 },
];

export const transcriptionProvider = (id: string): TranscriptionProviderInfo | undefined => TRANSCRIPTION_PROVIDERS.find((p) => p.id === id);
export const transcriptionModel = (provider: string, id: string): TranscriptionModelInfo | undefined => TRANSCRIPTION_MODELS.find((m) => m.provider === provider && m.id === id);
export const transcriptionModelsFor = (provider: string): TranscriptionModelInfo[] => TRANSCRIPTION_MODELS.filter((m) => m.provider === provider);

/** "gpt-transcribe · GPT Transcribe · $0.0045/min · recommended" */
export function transcriptionChoiceLabel(m: TranscriptionModelInfo): string {
  const price = m.pricePerMinute === 0 ? "free (local)" : `$${m.pricePerMinute < 0.001 ? m.pricePerMinute.toFixed(5) : m.pricePerMinute.toFixed(4)}/min`;
  return [m.id, m.label, price, m.recommended ? "recommended" : m.deprecated ? `ends ${m.deprecated}` : ""].filter(Boolean).join(" · ");
}
