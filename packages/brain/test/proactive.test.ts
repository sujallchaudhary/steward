import type Anthropic from "@anthropic-ai/sdk";
import {
  type DB,
  createTask,
  decideDelivery,
  latestPlan,
  matters,
  nudges,
  recordUsage,
  respondToMatter,
  setMode,
  updateProfile,
  updateTask,
  upsertCalendarEvents,
} from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  type Button,
  ChainDecider,
  type Decider,
  assertNoFreeText,
  eveningCheckout,
  morningBrief,
  observerTick,
} from "../src/index.ts";

const TZ = "Asia/Kolkata";
const at = (local: string) => new Date(`${local}+05:30`);

let db: DB;
let close: (() => Promise<void>) | undefined;
afterAll(() => close?.());

beforeEach(async () => {
  await close?.();
  ({ db, close } = await createTestDb());
  await updateProfile(db, {
    timezone: TZ,
    settings: { wakeTime: "07:00", sleepTime: "23:00", quietHours: { start: "22:30", end: "08:00" }, nudgeBudget: 3 },
  });
});

/** Fake Anthropic client: `parse` returns whatever `respond(system)` gives, and counts calls. */
function fakeClient(respond: (system: string, user: string) => unknown) {
  const calls: Array<{ system: string; user: string }> = [];
  const client = {
    beta: {
      messages: {
        parse: async (params: { system: Array<{ text: string }>; messages: Array<{ content: string }> }) => {
          const system = params.system[0]!.text;
          const user = params.messages[0]!.content;
          calls.push({ system, user });
          return {
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            parsed_output: respond(system, user),
            usage: { input_tokens: 2000, output_tokens: 300 },
          };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

const yes: Decider = { name: "yes", yes: async () => 0.9 };
const no: Decider = { name: "no", yes: async () => 0.1 };

function notifier() {
  const sent: Array<{ text: string; buttons?: Button[][] }> = [];
  return { sent, notify: { send: async (text: string, buttons?: Button[][]) => (sent.push({ text, buttons }), sent.length) } };
}

const prepared = { interrupt: true, message: "Your promise to Priya is due in 3 hours.", prepared: "Draft: Hi Priya, here are the slides…" };

describe("observerTick", () => {
  it("does nothing (and calls no model) when nothing is due", async () => {
    const { client, calls } = fakeClient(() => prepared);
    const { notify, sent } = notifier();
    const report = await observerTick({ db, client, decider: yes, notify }, at("2026-12-16T10:00:00"));
    expect(report.due).toBe(0);
    expect(calls).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("prepares and sends a commitment nudge once, and only again on material change", async () => {
    const task = await createTask(db, { title: "Send slides", kind: "commitment", person: "Priya", dueAt: at("2026-12-16T13:00:00") });
    const { client, calls } = fakeClient(() => prepared);
    const { notify, sent } = notifier();
    const deps = { db, client, decider: yes, notify };

    const r1 = await observerTick(deps, at("2026-12-16T10:00:00"));
    expect(r1.sent).toEqual([`due_soon:${task.id}`]);
    expect(sent[0]?.text).toContain("Draft: Hi Priya");
    expect(sent[0]?.buttons?.[0]?.map((b) => b.text)).toEqual(["✅ Done", "⏰ In 3h", "🙅 Not useful"]);
    expect(calls).toHaveLength(1);

    // Same evidence five minutes later: no repeat, no model call.
    await observerTick(deps, at("2026-12-16T10:05:00"));
    expect(sent).toHaveLength(1);
    expect(calls).toHaveLength(1);

    // Material change: it becomes overdue → a new assessment.
    await observerTick(deps, at("2026-12-16T13:05:00"));
    expect(sent).toHaveLength(2);

    // Completing the task resolves the matter.
    await updateTask(db, task.id, { status: "done" });
    await observerTick(deps, at("2026-12-16T13:10:00"));
    const [m] = await db.select().from(matters);
    expect(m?.state).toBe("resolved");
  });

  it("defers during focus and quiet hours, without calling the model", async () => {
    await createTask(db, { title: "Pay rent", priority: 2, dueAt: at("2026-12-17T20:00:00") });
    const { client, calls } = fakeClient(() => prepared);
    const { notify, sent } = notifier();
    await setMode(db, "focus", { until: at("2026-12-16T23:00:00") }, at("2026-12-16T21:00:00"));
    const r = await observerTick({ db, client, decider: yes, notify }, at("2026-12-16T21:00:00"));
    expect(r.deferred[0]).toMatch(/focus/);
    expect(calls).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("lets the cheap screen and the model keep routine things private", async () => {
    await createTask(db, { title: "Renew passport", priority: 1, dueAt: at("2026-12-17T09:00:00") });
    const { client, calls } = fakeClient(() => ({ ...prepared, interrupt: false }));
    const { notify, sent } = notifier();
    const screened = await observerTick({ db, client, decider: no, notify }, at("2026-12-16T10:00:00"));
    expect(screened.held[0]).toMatch(/screen/);
    expect(calls).toHaveLength(0);

    await db.update(matters).set({ nextCheck: at("2026-12-16T10:00:00") });
    const vetoed = await observerTick({ db, client, decider: yes, notify }, at("2026-12-16T10:10:00"));
    expect(vetoed.held[0]).toMatch(/not worth/);
    expect(sent).toHaveLength(0);
    const [m] = await db.select().from(matters);
    expect(m?.prepared).toContain("Draft"); // work is kept privately
  });

  it("respects the proactive budget by reserving the worst case first", async () => {
    await createTask(db, { title: "Call bank", priority: 2, dueAt: at("2026-12-16T15:00:00") });
    await recordUsage(db, {
      route: "observer", model: "claude-opus-5-5", inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.45,
    });
    const { client, calls } = fakeClient(() => prepared);
    const { notify } = notifier();
    const r = await observerTick({ db, client, decider: yes, notify, proactiveBudgetUsd: 0.5 }, at("2026-12-16T10:00:00"));
    expect(r.deferred[0]).toMatch(/proactive budget/);
    expect(calls).toHaveLength(0);
  });

  it("records button feedback on the nudge", async () => {
    await createTask(db, { title: "Send slides", kind: "commitment", dueAt: at("2026-12-16T13:00:00") });
    const { client } = fakeClient(() => prepared);
    const { notify } = notifier();
    await observerTick({ db, client, decider: yes, notify }, at("2026-12-16T10:00:00"));
    const [m] = await db.select().from(matters);
    await respondToMatter(db, m!.id.slice(0, 8), "dismiss", at("2026-12-16T10:01:00"));
    const [n] = await db.select().from(nudges).where(eq(nudges.matterId, m!.id));
    expect(n?.response).toBe("dismissed");
  });
});

describe("decideDelivery", () => {
  const base = {
    matter: { impact: "medium" as const, deadline: null, snoozedUntil: null },
    tz: TZ,
    quiet: { start: "22:30", end: "08:00" },
    mode: null,
    interruptsToday: 0,
    dailyBudget: 3,
    rejection: { sent: 0, rejected: 0 },
    nextMorning: at("2026-12-17T08:00:00"),
  };
  it("lets urgent matters through quiet hours, but not routine ones", () => {
    const night = at("2026-12-16T23:30:00");
    expect(decideDelivery({ ...base, now: night }).action).toBe("defer");
    expect(
      decideDelivery({ ...base, now: night, matter: { impact: "high", deadline: at("2026-12-17T01:00:00"), snoozedUntil: null } }).action,
    ).toBe("send");
  });
  it("learns 'fewer of these' and enforces the interruption budget", () => {
    const now = at("2026-12-16T11:00:00");
    expect(decideDelivery({ ...base, now, rejection: { sent: 5, rejected: 4 } }).action).toBe("hold");
    expect(decideDelivery({ ...base, now, interruptsToday: 3 }).action).toBe("defer");
    expect(decideDelivery({ ...base, now }).action).toBe("send");
  });
});

describe("decider", () => {
  it("refuses free-text features (privacy rule for third-party deciders)", () => {
    expect(() => assertNoFreeText({ matter_type: "due_soon", hours: 3 })).not.toThrow();
    expect(() => assertNoFreeText({ title: "Send the slides to Priya about the merger" })).toThrow(/free text/);
  });
  it("falls back through the chain and finally to a neutral answer", async () => {
    const broken: Decider = { name: "broken", yes: async () => { throw new Error("down"); } };
    expect(await new ChainDecider([broken, yes]).yes("q", {})).toBe(0.9);
    expect(await new ChainDecider([broken]).yes("q", {})).toBe(0.5);
  });
});

describe("rituals", () => {
  it("morning brief saves the plan with real task ids", async () => {
    const t = await createTask(db, { title: "Write proposal", priority: 2 });
    const { client } = fakeClient(() => ({
      day_shape: "open",
      priorities: [{ task_id: t.id.slice(0, 8), title: "Write proposal", why: "deadline Friday" }, { task_id: "deadbeef", title: "Made up", why: "x" }],
      message: "Open day. Focus: • Write proposal",
    }));
    const r = await morningBrief({ db, client }, at("2026-12-16T08:00:00"));
    expect(r.fallback).toBe(false);
    const plan = await latestPlan(db, "2026-12-16");
    expect(plan?.priorities[0]?.taskId).toBe(t.id);
    expect(plan?.priorities[1]?.taskId).toBeUndefined(); // unknown ids are dropped, not trusted
    // The timetable is built in code from the chosen priorities and appended to the message.
    expect(plan?.schedule?.blocks.some((b) => b.title === "Write proposal")).toBe(true);
    expect(r.text).toMatch(/Your day:\n\d\d:\d\d–\d\d:\d\d Write proposal/);
  });

  it("tells the model the day's real capacity: free time, pace and best hours", async () => {
    const t = await createTask(db, { title: "Deep work", estMin: 60 });
    let seen = "";
    const { client } = fakeClient((_system, user) => {
      seen = user;
      return { day_shape: "open", priorities: [{ task_id: t.id.slice(0, 8), title: "Deep work", why: "x" }], message: "Go." };
    });
    await morningBrief({ db, client }, at("2026-12-16T08:00:00"));
    expect(seen).toMatch(/Free time left today: \d+h \d+m/);
    expect(seen).toMatch(/pace isn't learned yet/);
    expect(seen).toMatch(/Best focus hours: \d\d:\d\d–\d\d:\d\d \(assumed\)/);
  });

  it("overcommitment guard: what doesn't fit today gets a code-built line with its tentative day", async () => {
    // Booked until 19:00; work ends 22:00 (an hour before bed): about 3 hours free today.
    await upsertCalendarEvents(db, [{ id: "cal:day", calendarId: "cal", summary: "Workshop", start: at("2026-12-16T08:00:00"), end: at("2026-12-16T19:00:00") }]);
    const a = await createTask(db, { title: "Write proposal", estMin: 120 });
    const b = await createTask(db, { title: "Tax filing", estMin: 90 });
    const { client } = fakeClient(() => ({
      day_shape: "stacked",
      priorities: [{ task_id: a.id.slice(0, 8), title: "Write proposal", why: "x" }, { task_id: b.id.slice(0, 8), title: "Tax filing", why: "y" }],
      message: "Stacked day.",
    }));
    const r = await morningBrief({ db, client }, at("2026-12-16T08:00:00"));
    expect(r.text).toMatch(/Doesn't fit today \(≈\d.* of work, ≈\d.* free\):\n• Tax filing \(≈90 min\) → tentatively Thu/);
    expect(r.text).not.toMatch(/Doesn't fit today: /); // the guard replaces the plain line
  });

  it("falls back to a deterministic brief and check-out when the model is unavailable", async () => {
    await createTask(db, { title: "Inbox zero" });
    const broken = { beta: { messages: { parse: async () => { throw new Error("overloaded"); } } } } as unknown as Anthropic;
    const brief = await morningBrief({ db, client: broken }, at("2026-12-16T08:00:00"));
    expect(brief.fallback).toBe(true);
    expect(brief.text).toContain("Inbox zero");
    const checkout = await eveningCheckout({ db, client: broken }, at("2026-12-16T21:30:00"));
    expect(checkout.fallback).toBe(true);
    expect(checkout.text).toMatch(/energy/);
  });
});

describe("drift", () => {
  const leisure = (hhmm: string) => ({
    start: at(`2026-12-16T${hhmm}:00`).toISOString(),
    end: new Date(at(`2026-12-16T${hhmm}:00`).getTime() + 15 * 60_000).toISOString(),
    seconds: 900,
    source: "ios" as const,
    device: "iPhone",
    app: "com.burbn.instagram",
    domain: null,
  });

  it("checks in kindly about unplanned leisure when planned work is waiting, but not during a declared break", async () => {
    const { ingestBlocks, savePlan } = await import("@steward/core");
    await savePlan(db, "2026-12-16", { priorities: [{ title: "Write proposal" }] });
    await ingestBlocks(db, [leisure("14:00"), leisure("14:15"), leisure("14:30"), leisure("14:45")]);
    const { client } = fakeClient(() => ({ interrupt: true, message: "Looks like a long scroll.", prepared: "Smallest next step: open the proposal doc and write the first heading." }));
    const { notify, sent } = notifier();
    const r = await observerTick({ db, client, decider: yes, notify }, at("2026-12-16T15:00:00"));
    expect(r.sent.some((k) => k.startsWith("drift:"))).toBe(true);
    expect(sent.at(-1)?.buttons?.[0]?.map((b) => b.text)).toEqual(["☕ It's a break", "▶ Back to it (45m)", "🙅 Leave me be"]);
  });

  it("stays silent when the same time was a declared break", async () => {
    const { ingestBlocks, savePlan } = await import("@steward/core");
    await savePlan(db, "2026-12-16", { priorities: [{ title: "Write proposal" }] });
    await setMode(db, "break", { until: at("2026-12-16T15:00:00") }, at("2026-12-16T13:55:00"));
    await ingestBlocks(db, [leisure("14:00"), leisure("14:15"), leisure("14:30"), leisure("14:45")]);
    const { client, calls } = fakeClient(() => prepared);
    const { notify, sent } = notifier();
    const r = await observerTick({ db, client, decider: yes, notify }, at("2026-12-16T15:00:00"));
    const all = await db.select().from(matters);
    expect(all.some((m) => m.type === "drift")).toBe(false);
    expect(r.sent.some((k) => k.startsWith("drift:"))).toBe(false);
    expect(sent.every((s) => !/scroll/i.test(s.text))).toBe(true);
    void calls;
  });

  it("never nags on a day with nothing planned", async () => {
    const { ingestBlocks } = await import("@steward/core");
    await ingestBlocks(db, [leisure("14:00"), leisure("14:15"), leisure("14:30"), leisure("14:45")]);
    const { client } = fakeClient(() => prepared);
    const { notify } = notifier();
    await observerTick({ db, client, decider: yes, notify }, at("2026-12-16T15:00:00"));
    expect((await db.select().from(matters)).some((m) => m.type === "drift")).toBe(false);
  });
});
