import { BudgetExceededError } from "@steward/brain";
import { type DB, ALERT_COOLDOWN_MS, interruptsSince, messages, nudges, recordUsage, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type AlertChannel, Alerts, currentProblems, jobProblem, trackFailures } from "../src/alerts.ts";
import { whileTyping } from "../src/bot.ts";
import { EventBus } from "../src/events.ts";
import { guardedJob } from "../src/jobs.ts";

let db: DB;
let close: () => Promise<void>;
const T0 = new Date("2026-12-16T05:00:00Z");
const log = pino({ level: "silent" });

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(nudges);
  await db.delete(messages);
});

/** A fake chat channel that records what it delivered. */
function channel(name: AlertChannel["name"], up: boolean | (() => boolean)) {
  const sent: string[] = [];
  const ch: AlertChannel = {
    name,
    send: async (text) => {
      const ok = typeof up === "function" ? up() : up;
      if (ok) sent.push(text);
      return { delivered: ok, id: ok && name === "telegram" ? 42 : undefined };
    },
  };
  return { ch, sent };
}

const problem = { key: "job:calendar-sync", kind: "job" as const, title: "Calendar sync keeps failing", detail: "boom" };

describe("alerts: once, then cool down", () => {
  it("sends one message, stays quiet for 24h per key, then may alert again", async () => {
    let clock = T0;
    const tg = channel("telegram", true);
    const bus = new EventBus();
    const events: string[] = [];
    bus.subscribe((t) => events.push(t));
    const alerts = new Alerts({ db, log, bus, channels: () => [tg.ch], now: () => clock });

    expect(await alerts.raise(problem)).toBe("sent");
    expect(await alerts.raise(problem)).toBe("cooling");
    clock = new Date(T0.getTime() + ALERT_COOLDOWN_MS - 60_000);
    expect(await alerts.raise({ ...problem, detail: "boom again" })).toBe("cooling");
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0]).toMatch(/Calendar sync keeps failing/);

    // Recorded like any proactive message (conversation + live update), logged as an alert nudge.
    const saved = await db.select().from(messages);
    expect(saved.map((m) => [m.role, m.source, m.telegramMessageId])).toEqual([["assistant", "proactive", 42]]);
    expect(events).toContain("messages");
    const [n] = await db.select().from(nudges);
    expect(n).toMatchObject({ type: "alert", matterKey: "alert:job:calendar-sync", telegramMessageId: 42 });
    // Alerts don't use up the proactive nudge budget.
    expect(await interruptsSince(db, new Date(0))).toBe(0);

    // A different key isn't affected by this cooldown.
    expect(await alerts.raise({ ...problem, key: "job:feeds-sync" })).toBe("sent");

    clock = new Date(T0.getTime() + ALERT_COOLDOWN_MS + 60_000);
    expect(await alerts.raise(problem)).toBe("sent");
    expect(tg.sent).toHaveLength(3);
  });

  it("never alerts through the failing channel: Telegram down → WhatsApp, and back", async () => {
    const tg = channel("telegram", true);
    const wa = channel("whatsapp", true);
    const alerts = new Alerts({ db, log, channels: () => [tg.ch, wa.ch], now: () => T0 });
    expect(await alerts.raise({ key: "telegram", kind: "telegram", title: "Telegram bot stopped", detail: "token rejected" })).toBe("sent");
    expect(tg.sent).toHaveLength(0);
    expect(wa.sent).toEqual(["⚠️ Telegram bot stopped\ntoken rejected"]);

    expect(await alerts.raise({ key: "whatsapp", kind: "whatsapp", title: "WhatsApp disconnected", detail: "logged out" })).toBe("sent");
    expect(tg.sent).toHaveLength(1);
    expect(wa.sent).toHaveLength(1);
  });

  it("falls back to the next channel when the first can't deliver or throws", async () => {
    const throwing: AlertChannel = { name: "telegram", send: async () => Promise.reject(new Error("network")) };
    const wa = channel("whatsapp", true);
    const alerts = new Alerts({ db, log, channels: () => [throwing, wa.ch], now: () => T0 });
    expect(await alerts.raise(problem)).toBe("sent");
    expect(wa.sent).toHaveLength(1);
  });

  it("when no channel works: shown on the dashboard, not logged, retried on the next raise", async () => {
    let waUp = false;
    const tg = channel("telegram", false);
    const wa = channel("whatsapp", () => waUp);
    const alerts = new Alerts({ db, log, channels: () => [tg.ch, wa.ch], now: () => T0 });
    expect(await alerts.raise(problem)).toBe("undelivered");
    expect(alerts.active()).toEqual([expect.objectContaining({ key: "job:calendar-sync", notified: false, since: T0.toISOString() })]);
    expect(await db.select().from(nudges)).toHaveLength(0);
    expect(await db.select().from(messages)).toHaveLength(0);

    waUp = true;
    expect(await alerts.raise(problem)).toBe("sent");
    expect(alerts.active()[0]?.notified).toBe(true);
  });

  it("dashboard list: dismiss hides a problem, resolve removes it, sync reconciles status problems", async () => {
    const tg = channel("telegram", true);
    const alerts = new Alerts({ db, log, channels: () => [tg.ch], now: () => T0 });
    await alerts.raise(problem);
    await alerts.sync(["google", "budget"], [{ key: "google", kind: "google", title: "Google needs reconnecting", detail: "revoked" }]);
    expect(alerts.active().map((p) => p.key).sort()).toEqual(["google", "job:calendar-sync"]);

    expect(alerts.dismiss("google")).toBe(true);
    expect(alerts.dismiss("nope")).toBe(false);
    expect(alerts.active().map((p) => p.key)).toEqual(["job:calendar-sync"]);

    await alerts.sync(["google", "budget"], []); // Google fixed: gone; the job problem isn't touched by this family
    alerts.resolve("job:calendar-sync");
    expect(alerts.active()).toEqual([]);
  });
});

describe("status-based problems", () => {
  it("detects a stopped Telegram bot, logged-out WhatsApp, Google needing reconnect and the spend cap", async () => {
    const none = await currentProblems(db, { telegram: () => ({ state: "running" }), whatsapp: () => ({ state: "open" }), google: async () => ({ status: "connected" }), dailyBudgetUsd: () => 2 }, T0);
    expect(none).toEqual([]);

    await recordUsage(db, { route: "chat", model: "claude-opus-5-5", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 2.5, at: T0 });
    const found = await currentProblems(
      db,
      {
        telegram: () => ({ state: "error", error: "Telegram rejected the bot token" }),
        whatsapp: () => ({ state: "unlinked", error: "WhatsApp removed Steward's linked device. Link again to continue." }),
        google: async () => ({ status: "needs_reconnect", lastError: "invalid_grant" }),
        dailyBudgetUsd: () => 2,
      },
      T0,
    );
    expect(found.map((p) => p.key)).toEqual(["telegram", "whatsapp", "google", "budget"]);
    expect(found[0]!.detail).toMatch(/rejected the bot token/);
    expect(found[2]!.detail).toMatch(/invalid_grant/);
    expect(found[3]!.detail).toMatch(/\$2\.00/);
  });
});

describe("background job failure counter", () => {
  it("alerts after 3 consecutive failures (rethrowing each time) and clears on the next success", async () => {
    const onFailing = vi.fn();
    const onRecovered = vi.fn();
    let fail = true;
    const job = trackFailures("calendar-sync", async () => {
      if (fail) throw new Error("google 500");
      return "ok";
    }, { onFailing, onRecovered });

    await expect(job()).rejects.toThrow("google 500");
    await expect(job()).rejects.toThrow("google 500");
    expect(onFailing).not.toHaveBeenCalled();
    await expect(job()).rejects.toThrow("google 500");
    expect(onFailing).toHaveBeenCalledTimes(1);
    expect(onFailing.mock.calls[0]!.slice(0, 2)).toEqual(["calendar-sync", 3]);

    fail = false;
    expect(await job()).toBe("ok");
    expect(onRecovered).toHaveBeenCalledWith("calendar-sync");

    // A success in between resets the streak.
    fail = true;
    await expect(job()).rejects.toThrow();
    await expect(job()).rejects.toThrow();
    fail = false;
    await job();
    fail = true;
    await expect(job()).rejects.toThrow();
    expect(onFailing).toHaveBeenCalledTimes(1);
  });

  it("guardedJob raises one job alert through Alerts, and treats the spend cap as a budget alert, not a failure", async () => {
    const tg = channel("telegram", true);
    const alerts = new Alerts({ db, log, channels: () => [tg.ch], now: () => T0 });
    const deps = { alerts, limits: () => ({ dailyBudgetUsd: 2, proactiveBudgetUsd: 0.5 }) };

    const broken = guardedJob(deps, "feeds-sync", async () => {
      throw new Error("feed parse error");
    });
    for (let i = 0; i < 5; i++) await expect(broken()).rejects.toThrow();
    expect(tg.sent.filter((t) => t.includes("feeds-sync"))).toHaveLength(1);
    expect(alerts.active().find((p) => p.key === "job:feeds-sync")?.detail).toMatch(/5 times in a row/);

    const capped = guardedJob(deps, "memory-reflect", async () => {
      throw new BudgetExceededError("daily LLM budget spent");
    });
    for (let i = 0; i < 3; i++) await expect(capped()).rejects.toThrow();
    await vi.waitFor(() => expect(alerts.active().some((p) => p.key === "budget")).toBe(true));
    expect(alerts.active().some((p) => p.key === "job:memory-reflect")).toBe(false);
    await vi.waitFor(() => expect(tg.sent.filter((t) => t.includes("budget"))).toHaveLength(1));
  });

  it("formats job problems with the last error", () => {
    expect(jobProblem("calendar-sync", 3, new Error("x".repeat(400))).detail.length).toBeLessThan(260);
  });
});

describe("typing indicator keepalive", () => {
  it("re-sends the chat action until the work finishes, then stops", async () => {
    vi.useFakeTimers();
    try {
      let pings = 0;
      let finish!: (v: string) => void;
      const done = whileTyping(
        async () => void pings++,
        () => new Promise<string>((r) => (finish = r)),
        4_000,
      );
      expect(pings).toBe(1);
      await vi.advanceTimersByTimeAsync(12_500);
      expect(pings).toBe(4);
      finish("reply");
      expect(await done).toBe("reply");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(pings).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failing chat action never breaks the reply", async () => {
    expect(await whileTyping(() => Promise.reject(new Error("429")), async () => "ok")).toBe("ok");
  });
});
