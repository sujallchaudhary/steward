import type Anthropic from "@anthropic-ai/sdk";
import { type DB, createGoal, decideDelivery, listInsights, proposeInsight, respondInsight, updateProfile, weeklyPlanFor } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildStateSnapshot, memoryBlock, reviewedWeek, weeklyReview } from "../src/index.ts";
import { getProfile } from "@steward/core";

let db: DB;
let close: () => Promise<void>;
const at = (s: string) => new Date(`${s}+05:30`);
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata", settings: { weekStartsOn: 1 } });
});
afterAll(() => close());

describe("weeklyReview", () => {
  it("reviews the right week: Sunday evening → this week, Monday morning → last week", () => {
    expect(reviewedWeek(at("2026-12-20T18:00:00"), "Asia/Kolkata", 1)).toBe("2026-12-14");
    expect(reviewedWeek(at("2026-12-21T08:00:00"), "Asia/Kolkata", 1)).toBe("2026-12-14");
  });

  it("saves the review, proposes (not accepts) next week's priorities and insights, and validates goal ids", async () => {
    const goal = await createGoal(db, { title: "Ship Steward" });
    let userPrompt = "";
    const client = {
      beta: {
        messages: {
          parse: async (p: { messages: Array<{ content: string }> }) => {
            userPrompt = p.messages[0]!.content;
            return {
              model: "claude-opus-5-5",
              stop_reason: "end_turn",
              usage: { input_tokens: 5000, output_tokens: 800 },
              parsed_output: {
                message: "Solid week. • 4/6 priorities done…",
                wins: ["Shipped Phase 3"],
                misses: ["Bank call slipped"],
                insights: [{ text: "Plans hold on days you start before 9", evidence: "4 of 4 such days" }],
                next_week_priorities: [
                  { title: "Ship Phase 4", why: "close the loop", goal_id: goal.id.slice(0, 8) },
                  { title: "Make up goal", why: "x", goal_id: "deadbeef" },
                ],
                mute_suggestions: [{ type: "free_gap", reason: "dismissed 4/5" }, { type: "not_a_type", reason: "?" }],
              },
            };
          },
        },
      },
    } as unknown as Anthropic;

    const r = await weeklyReview({ db, client }, at("2026-12-20T18:00:00"));
    expect(r.fallback).toBe(false);
    expect(r.nextWeek).toBe("2026-12-21");
    expect(userPrompt).toContain("Week starting 2026-12-14");
    expect(r.priorities[0]).toMatchObject({ title: "Ship Phase 4", goalId: goal.id });
    expect(r.priorities[1]?.goalId).toBeUndefined(); // unknown id dropped
    expect(r.muteSuggestions).toEqual([]); // only types that actually sent nudges this week
    const plan = await weeklyPlanFor(db, "2026-12-21");
    expect(plan?.accepted).toBe(false); // the user decides
    expect((await listInsights(db, ["proposed"])).map((i) => i.text)).toContain("Plans hold on days you start before 9");
  });

  it("falls back to a plain summary when the model is unavailable", async () => {
    const broken = { beta: { messages: { parse: async () => { throw new Error("down"); } } } } as unknown as Anthropic;
    const r = await weeklyReview({ db, client: broken }, at("2026-12-27T18:00:00"));
    expect(r.fallback).toBe(true);
    expect(r.text).toMatch(/priorities/);
  });
});

describe("memory and steering", () => {
  it("confirmed insights join the always-loaded memory; accepted priorities reach the snapshot", async () => {
    const i = await proposeInsight(db, { text: "Energy dips after 15:00" });
    expect(await memoryBlock(db, await getProfile(db))).not.toContain("Energy dips");
    await respondInsight(db, i.id, "confirm");
    expect(await memoryBlock(db, await getProfile(db))).toMatch(/What you remember about the user[\s\S]*\] \(pattern\) Energy dips after 15:00/);

    const { saveWeeklyPlan } = await import("@steward/core");
    await saveWeeklyPlan(db, "2026-12-21", { priorities: [{ title: "Ship Phase 4" }], accepted: true });
    const snap = await buildStateSnapshot(db, await getProfile(db), at("2026-12-22T10:00:00"));
    expect(snap).toContain("This week's priorities (agreed in the weekly review): 1. Ship Phase 4");
  });

  it("muted nudge types are held unless high impact", () => {
    const base = {
      now: at("2026-12-22T11:00:00"),
      tz: "Asia/Kolkata",
      quiet: { start: "22:30", end: "08:00" },
      mode: null,
      interruptsToday: 0,
      dailyBudget: 3,
      rejection: { sent: 0, rejected: 0 },
      nextMorning: at("2026-12-23T08:00:00"),
      muted: true,
    };
    expect(decideDelivery({ ...base, matter: { impact: "low", deadline: null, snoozedUntil: null } }).action).toBe("hold");
    expect(decideDelivery({ ...base, matter: { impact: "high", deadline: null, snoozedUntil: null } }).action).toBe("send");
  });
});
