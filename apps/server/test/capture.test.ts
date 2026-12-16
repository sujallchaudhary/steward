import type Anthropic from "@anthropic-ai/sdk";
import { type DB, createTrack, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBot } from "../src/bot.ts";
import { captureLink } from "../src/capture.ts";
import { assertSafeUrl, extractMeta, inferType, isPrivateAddress, isoDurationMinutes, safeFetch } from "../src/integrations/web.ts";

let db: DB;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

describe("SSRF guardrail", () => {
  it("classifies private addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("rejects dangerous URLs before any request", () => {
    for (const u of ["file:///etc/passwd", "http://127.0.0.1/", "http://localhost:8080/", "http://169.254.169.254/latest/meta-data", "https://user:pw@example.com/", "http://example.com:6379/", "http://[::1]/", "http://metadata.google.internal/"]) {
      expect(() => assertSafeUrl(u), u).toThrow();
    }
    expect(assertSafeUrl("https://example.com/a?b=1").hostname).toBe("example.com");
  });
  it("blocks fetching local addresses", async () => {
    await expect(safeFetch("http://127.0.0.1:80/")).rejects.toThrow(/private/);
    await expect(safeFetch("http://localhost/")).rejects.toThrow(/internal/);
  });
});

describe("metadata", () => {
  it("extracts title, site, description and reading time", () => {
    const body = Array.from({ length: 40 }, () => "<p>" + "word ".repeat(30) + "</p>").join("");
    const html = `<html><head><title>Fallback</title><meta property="og:title" content="Understanding Ownership"><meta property="og:site_name" content="Rust Blog"><meta name="description" content="A gentle intro"></head><body><article>${body}</article></body></html>`;
    const m = extractMeta(html, "https://blog.rust-lang.org/ownership");
    expect(m).toMatchObject({ title: "Understanding Ownership", siteName: "Rust Blog", description: "A gentle intro", type: "article", estMin: 5 });
  });
  it("infers types and parses durations", () => {
    expect(inferType("https://arxiv.org/abs/1706.03762")).toBe("paper");
    expect(inferType("https://github.com/rust-lang/rustlings")).toBe("project");
    expect(inferType("https://www.coursera.org/learn/ml")).toBe("course");
    expect(isoDurationMinutes("PT1H2M30S")).toBe(63);
    expect(isoDurationMinutes("PT45S")).toBe(1);
  });
});

/** Fake Anthropic: `parse` answers the track-assignment question with track 0. */
const fakeClient = {
  beta: { messages: { parse: async () => ({ model: "claude-haiku-5-5", stop_reason: "end_turn", parsed_output: { track: 0 }, usage: { input_tokens: 100, output_tokens: 5 } }) } },
} as unknown as Anthropic;

describe("capture", () => {
  it("saves a link with metadata, files it under the right track, and de-duplicates", async () => {
    await createTrack(db, { title: "Rust", milestones: ["Ownership"] });
    const deps = {
      db,
      client: fakeClient,
      fetchMeta: async (url: string) => ({ url, title: "Rustlings", siteName: "GitHub", author: null, description: "Small exercises", type: "project" as const, estMin: 120 }),
    };
    const c = await captureLink(deps, "https://github.com/rust-lang/rustlings?utm_source=share", { source: "telegram", note: "for the weekend" });
    expect(c).toMatchObject({ duplicate: false, placement: "queued", trackTitle: "Rust" });
    expect(c.item).toMatchObject({ title: "Rustlings", type: "project", estMin: 120, note: "for the weekend", url: "https://github.com/rust-lang/rustlings" });
    expect((await captureLink(deps, "https://github.com/rust-lang/rustlings", { source: "telegram" })).duplicate).toBe(true);
  });

  it("the bot saves shared links without calling the chat agent, and Start/Finished flow works", async () => {
    const sent: Array<{ text: string; reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> } }> = [];
    const agentCalls: string[] = [];
    const bot = createBot({
      token: "123456:TEST-TOKEN-xxxxxxxxxxxxxxxxxxxx",
      allowedChatId: 7,
      db,
      log: pino({ level: "silent" }),
      botInfo: { id: 1, is_bot: true, first_name: "S", username: "s_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false, can_manage_bots: false } as never,
      onText: async (t) => (agentCalls.push(t), "ok"),
      capture: (url, note) =>
        captureLink({ db, fetchMeta: async (u) => ({ url: u, title: "The Rust Book ch. 4", siteName: "rust-lang.org", author: null, description: null, type: "article", estMin: 25 }) }, url, { note, source: "telegram" }),
    });
    bot.api.config.use(async (_p, method, payload) => {
      if (method === "sendMessage") sent.push(payload as never);
      return { ok: true, result: true } as never;
    });
    const msg = (text: string, id: number) => ({
      update_id: id,
      message: { message_id: id, date: 0, chat: { id: 7, type: "private" as const, first_name: "U" }, from: { id: 7, is_bot: false, first_name: "U" }, text },
    });
    await bot.handleUpdate(msg("Ownership chapter https://doc.rust-lang.org/book/ch04-00.html", 1));
    expect(agentCalls).toEqual([]);
    expect(sent[0]?.text).toContain("The Rust Book ch. 4");
    expect(sent[0]?.text).toContain("25 min");
    const start = sent[0]!.reply_markup!.inline_keyboard[0]![0]!.callback_data;
    expect(start).toMatch(/^l:[0-9a-f]{8}:start$/);

    const cb = (data: string, id: number) => ({
      update_id: id,
      callback_query: { id: String(id), chat_instance: "c", data, from: { id: 7, is_bot: false, first_name: "U" }, message: { message_id: 9, date: 0, chat: { id: 7, type: "private" as const, first_name: "U" }, text: "x" } },
    });
    await bot.handleUpdate(cb(start, 2));
    // No model wired in: the deterministic session goal is shown and the check questions are stored.
    expect(sent.at(-1)?.text).toMatch(/🎯 Goal: Read “The Rust Book ch\. 4” in about 25 minutes/);
    const done = sent.at(-1)!.reply_markup!.inline_keyboard[0]![0]!.callback_data;
    expect(done).toMatch(/:done$/);
    await bot.handleUpdate(cb(done, 3));
    expect(sent.at(-1)?.text).toMatch(/Quick check, in your own words[\s\S]*1\. What's the main idea/);
  });
});
