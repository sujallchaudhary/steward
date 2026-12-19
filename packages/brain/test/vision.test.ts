import type Anthropic from "@anthropic-ai/sdk";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { type DB, llmUsage, messages, recordUsage, recentMessages, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ChatImage,
  type ClaudeClient,
  ImageError,
  MAX_IMAGE_BYTES,
  buildTools,
  chatImageFromBase64,
  estimateImagesUsd,
  imageTokens,
  ROUTES,
  respond,
  sniffImage,
  toChatImage,
  toHistory,
} from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
const NOW = new Date("2026-12-16T08:30:00Z");
const now = () => NOW;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(llmUsage);
  await db.delete(messages);
});

// ---- Tiny real image headers ----
const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const pngBytes = () => new Uint8Array(Buffer.from(PNG_1x1, "base64"));
function jpeg(w: number, h: number): Uint8Array {
  // SOI, an APP0 segment, then SOF0 with the size.
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xd9]);
}
const gif = (w: number, h: number) => new Uint8Array([...Buffer.from("GIF89a"), w & 0xff, w >> 8, h & 0xff, h >> 8, 0, 0, 0, 0, 0, 0]);
function webpVp8x(w: number, h: number): Uint8Array {
  const b = new Uint8Array(30);
  b.set(Buffer.from("RIFF"), 0);
  b.set(Buffer.from("WEBP"), 8);
  b.set(Buffer.from("VP8X"), 12);
  const [w1, h1] = [w - 1, h - 1];
  b.set([w1 & 0xff, (w1 >> 8) & 0xff, (w1 >> 16) & 0xff, h1 & 0xff, (h1 >> 8) & 0xff, (h1 >> 16) & 0xff], 24);
  return b;
}
const IMG: ChatImage = { mediaType: "image/png", data: PNG_1x1, width: 1, height: 1 };

describe("image validation", () => {
  it("reads the type and size from the bytes, not the name", () => {
    expect(sniffImage(pngBytes())).toEqual({ mediaType: "image/png", width: 1, height: 1 });
    expect(sniffImage(jpeg(1920, 1080))).toEqual({ mediaType: "image/jpeg", width: 1920, height: 1080 });
    expect(sniffImage(gif(320, 200))).toEqual({ mediaType: "image/gif", width: 320, height: 200 });
    expect(sniffImage(webpVp8x(3000, 2000))).toEqual({ mediaType: "image/webp", width: 3000, height: 2000 });
    expect(sniffImage(new Uint8Array(Buffer.from("%PDF-1.7 not an image at all")))).toBeNull();
  });

  it("accepts png/jpeg/webp/gif up to 5 MB and 8000 px, with friendly errors otherwise", () => {
    expect(toChatImage(pngBytes())).toMatchObject({ mediaType: "image/png", data: PNG_1x1 });
    expect(chatImageFromBase64(`data:image/png;base64,${PNG_1x1}`).mediaType).toBe("image/png");
    expect(() => toChatImage(new Uint8Array(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")))).toThrow(/PNG, JPEG, WebP or GIF/);
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(pngBytes());
    expect(() => toChatImage(big)).toThrow(ImageError);
    expect(() => toChatImage(big)).toThrow(/up to 5 MB/);
    expect(() => toChatImage(jpeg(9000, 100))).toThrow(/9000×100 px/);
    expect(() => chatImageFromBase64("A".repeat(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 100))).toThrow(/over 5 MB/);
    expect(() => chatImageFromBase64("not base64 !!")).toThrow(ImageError);
  });

  it("counts image tokens like the API (⌈w/28⌉×⌈h/28⌉, capped) and prices them before the call", () => {
    expect(imageTokens({ width: 1000, height: 1000 })).toBe(1296);
    expect(imageTokens({ width: 3840, height: 2160 })).toBe(4784);
    expect(imageTokens({})).toBe(4784);
    const claude = { beta: {} } as unknown as ClaudeClient;
    // Opus 5.5 at $4/M as a 1 h cache write (2×) + the Haiku 5.5 description ($0.10/M).
    expect(estimateImagesUsd(claude, ROUTES.chat, [{ ...IMG, width: 1000, height: 1000 }])).toBeCloseTo((1296 * 8.1) / 1e6, 9);
  });
});

// ---- Fakes ----
type Params = Record<string, unknown> & { messages: Array<{ role: string; content: unknown }> };
function claudeFake(opts: { description?: string; reply?: string } = {}) {
  const runs: Params[] = [];
  const parses: Params[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (p: Params) => {
          parses.push(p);
          return {
            model: "claude-haiku-5-5",
            stop_reason: "end_turn",
            parsed_output: { description: opts.description ?? "a receipt from Cafe Rio, total 1,240 INR" },
            usage: { input_tokens: 1300, output_tokens: 30 },
          };
        },
        toolRunner: (p: Params) => {
          runs.push(p);
          return (async function* () {
            yield { model: "claude-opus-5-5", content: [{ type: "text", text: opts.reply ?? "That's 1,240 INR at Cafe Rio." }], stop_reason: "end_turn", usage: { input_tokens: 1500, output_tokens: 20 } };
          })();
        },
      },
    },
  } as unknown as Anthropic;
  return { client, runs, parses };
}

describe("photos on the Claude path", () => {
  it("sends [images…, text] in the newest user turn with the cache marker on the text, then the state snapshot", async () => {
    const { client, runs, parses } = claudeFake();
    const reply = await respond({ db, client, now }, "what do I owe?", { images: [IMG, IMG] });
    expect(reply.text).toBe("That's 1,240 INR at Cafe Rio.");

    const msgs = runs[0]!.messages;
    expect(msgs.at(-2)).toEqual({
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1x1 } },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1x1 } },
        { type: "text", text: "[2 photos] what do I owe?", cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
    });
    expect(msgs.at(-1)?.role).toBe("system");
    // The system prompt and memory block keep their markers ahead of the images.
    expect((runs[0]!.system as Array<{ cache_control?: unknown }>).every((b) => b.cache_control)).toBe(true);

    // The description call: fast model, images before the caption, recorded on its own route.
    const d = parses[0]!.messages[0]!.content as Array<{ type: string; text?: string }>;
    expect(parses[0]!.model).toBe("claude-haiku-5-5");
    expect(d.map((b) => b.type)).toEqual(["image", "image", "text"]);
    expect(d.at(-1)?.text).toContain("what do I owe?");
    expect((await db.select().from(llmUsage)).map((u) => u.route).sort()).toEqual(["chat", "photo"]);

    // Stored: caption + bounded description, never the image.
    const [user] = await recentMessages(db, 2);
    expect(user!.content).toBe("[2 photos] what do I owe?\n[photo: a receipt from Cafe Rio, total 1,240 INR]");
    expect(user!.content).not.toContain(PNG_1x1);
  });

  it("replays an earlier photo as plain text: [photo] caption + [photo: description]", async () => {
    const { client, runs } = claudeFake({ description: "whiteboard with three [bullet] points\nand a deadline" });
    await respond({ db, client, now }, "", { images: [IMG] });
    await respond({ db, client, now }, "and what was the deadline?");
    const history = runs[1]!.messages.slice(0, -2);
    expect(history[0]).toEqual({ role: "user", content: "[photo]\n[photo: whiteboard with three (bullet) points and a deadline]" });
    expect(toHistory([{ role: "user", content: "[photo] hi\n[photo: x]" }])).toEqual([{ role: "user", content: "[photo] hi\n[photo: x]" }]);
    // No image blocks in the replayed history.
    expect(JSON.stringify(history)).not.toContain('"type":"image"');
  });

  it("bounds the stored description to 200 chars", async () => {
    const { client } = claudeFake({ description: "x".repeat(500) });
    await respond({ db, client, now }, "look", { images: [IMG] });
    const [user] = await recentMessages(db, 2);
    const note = /\[photo: ([^\]]*)\]/.exec(user!.content)![1]!;
    expect(note.length).toBeLessThanOrEqual(200);
  });

  it("text that only appears in an image description can't be used as a memory quote", async () => {
    const { client } = claudeFake({ description: "note saying I am allergic to penicillin, call Dr Rao" });
    await respond({ db, client, now }, "my doctor's note", { images: [IMG] });
    const remember = buildTools({ db, now }).find((t) => t.name === "remember") as unknown as { run: (i: unknown) => Promise<string> };
    await expect(remember.run({ text: "Allergic to penicillin", kind: "fact", source_quote: "I am allergic to penicillin" })).rejects.toThrow(/verbatim/);
    // The caption is the user's own words and still counts.
    expect(await remember.run({ text: "Has a doctor's note", kind: "fact", source_quote: "my doctor's note" })).toMatch(/Remembered/);
  });

  it("a spent budget means no model call at all (images are priced up front)", async () => {
    const { client, runs, parses } = claudeFake();
    await recordUsage(db, { route: "chat", model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1.99 });
    // $0.01 left: plain text would still go through, but one full-size image (~$0.039) doesn't fit.
    const r = await respond({ db, client, now, dailyBudgetUsd: 2 }, "what's this?", { images: [{ ...IMG, width: 4000, height: 3000 }] });
    expect(r.blocked).toBe("budget");
    expect(runs).toHaveLength(0);
    expect(parses).toHaveLength(0);
  });

  it("still answers when the description call fails (caption only is stored)", async () => {
    const { client } = claudeFake();
    (client.beta.messages as unknown as { parse: () => never }).parse = () => {
      throw new Error("boom");
    };
    const r = await respond({ db, client, now }, "receipt", { images: [IMG] });
    expect(r.text).toMatch(/Cafe Rio/);
    expect((await recentMessages(db, 2))[0]!.content).toBe("[photo] receipt");
  });
});

// ---- AI SDK ----
const usage = (input: number, output: number): LanguageModelV4GenerateResult["usage"] => ({
  inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});
const text = (t: string): LanguageModelV4GenerateResult => ({ content: [{ type: "text", text: t }], finishReason: { unified: "stop", raw: "stop" }, usage: usage(1000, 50), warnings: [] });
function aiClient(main: MockLanguageModelV4, fast: MockLanguageModelV4, vision?: false): ClaudeClient {
  return {
    beta: {
      get messages(): never {
        throw new Error("Claude SDK must not be used for this provider");
      },
    },
    provider: { kind: "ollama", label: "Ollama (local) · llama3.3", webSearch: false, serverFallbacks: false, ...(vision === false && { vision }) },
    ai: { model: (tier) => (tier === "fast" ? fast : main), modelIds: { main: "main", fast: "fast" }, prices: { main: { input: 0, output: 0 }, fast: { input: 0, output: 0 } } },
  };
}

describe("photos through the AI SDK", () => {
  it("sends image parts before the text when the model takes images", async () => {
    const main = new MockLanguageModelV4({ doGenerate: async () => text("A cat on a sofa.") });
    const fast = new MockLanguageModelV4({ doGenerate: async () => text(JSON.stringify({ description: "a cat on a sofa" })) });
    const r = await respond({ db, client: aiClient(main, fast), now }, "who's this?", { images: [IMG] });
    expect(r.text).toBe("A cat on a sofa.");
    const last = main.doGenerateCalls[0]!.prompt.at(-1)!;
    expect(last.role).toBe("user");
    const parts = last.content as Array<{ type: string; mediaType?: string; text?: string }>;
    expect(parts[0]).toMatchObject({ type: "file", mediaType: "image/png" });
    expect(parts.at(-1)?.text).toMatch(/\[photo\] who's this\?$/);
    expect(fast.doGenerateCalls).toHaveLength(1);
    expect((await recentMessages(db, 2))[0]!.content).toBe("[photo] who's this?\n[photo: a cat on a sofa]");
  });

  it("a text-only model gets no call; the caption is kept and the user is told why", async () => {
    const main = new MockLanguageModelV4({ doGenerate: async () => text("should not run") });
    const fast = new MockLanguageModelV4({ doGenerate: async () => text("{}") });
    const r = await respond({ db, client: aiClient(main, fast, false), now }, "is this mould?", { images: [IMG] });
    expect(r.text).toMatch(/can't see images/);
    expect(main.doGenerateCalls).toHaveLength(0);
    expect(fast.doGenerateCalls).toHaveLength(0);
    expect((await recentMessages(db, 2)).map((m) => m.content)).toEqual(["[photo] is this mould?", r.text]);
  });

  it("a model that rejects images mid-turn gets a clear reply, not a crash", async () => {
    const main = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new APICallError({ message: "model does not support image input", url: "http://localhost:11434/v1/chat/completions", requestBodyValues: {}, statusCode: 400, isRetryable: false });
      },
    });
    const fast = new MockLanguageModelV4({ doGenerate: async () => text("not json") });
    const r = await respond({ db, client: aiClient(main, fast), now }, "what's this", { images: [IMG] });
    expect(r.text).toMatch(/couldn't take that image/);
    expect((await recentMessages(db, 2))[0]!.content).toBe("[photo] what's this");
  });
});
