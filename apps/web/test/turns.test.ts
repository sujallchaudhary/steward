import { describe, expect, it } from "vitest";
import type { TurnEvent, TurnSnapshot } from "../src/lib/api.ts";
import { FAILURES_BEFORE_POLLING, nextRetryDelay, statusAfter } from "../src/lib/live.ts";
import { type LiveTurn, applyTurnEvent, formatMs, fromSnapshot, mergeSnapshot, pendingArrived, stepsSummary, turnHeadline } from "../src/lib/turns.ts";

const snap = (over: Partial<TurnSnapshot> = {}): TurnSnapshot => ({
  id: "t1",
  status: "running",
  startedAt: "2026-12-16T05:00:00Z",
  finishedAt: null,
  updatedAt: "2026-12-16T05:00:00Z",
  steps: [],
  thinking: "",
  text: "",
  reply: null,
  error: null,
  ...over,
});

/** Run events through the reducer from nothing. */
function run(events: TurnEvent[], start: LiveTurn | null = null) {
  let t = start;
  const resyncs: number[] = [];
  events.forEach((e, i) => {
    const r = applyTurnEvent(t, e, 1000 + i);
    t = r.turn;
    if (r.resync) resyncs.push(i);
  });
  return { turn: t, resyncs };
}

describe("turn event reducer", () => {
  it("builds the live view from start, steps, thinking and text", () => {
    const { turn, resyncs } = run([
      { turnId: "t1", kind: "start", startedAt: "x" },
      { turnId: "t1", kind: "thinking", delta: "Let me ", at: 0 },
      { turnId: "t1", kind: "thinking", delta: "check.", at: 7 },
      { turnId: "t1", kind: "step", step: { id: "s1", tool: "list_tasks", label: "Checking your tasks", status: "running" } },
      { turnId: "t1", kind: "step", step: { id: "s1", tool: "list_tasks", label: "Checking your tasks", status: "ok", ms: 412 } },
      { turnId: "t1", kind: "text", delta: "You have ", at: 0 },
      { turnId: "t1", kind: "text", delta: "3 tasks.", at: 9 },
    ]);
    expect(resyncs).toEqual([]);
    expect(turn).toMatchObject({ id: "t1", status: "running", thinking: "Let me check.", text: "You have 3 tasks." });
    expect(turn!.steps).toEqual([{ id: "s1", tool: "list_tasks", label: "Checking your tasks", status: "ok", ms: 412 }]);
    expect(turn!.lastProgressAt).toBe(1006);
  });

  it("ignores repeated deltas and asks for a resync on a gap", () => {
    const base = fromSnapshot(snap({ text: "Hello" }), 0);
    expect(applyTurnEvent(base, { turnId: "t1", kind: "text", delta: "llo", at: 2 }, 1)).toEqual({ turn: base, resync: false });
    expect(applyTurnEvent(base, { turnId: "t1", kind: "text", delta: "!", at: 9 }, 1)).toEqual({ turn: base, resync: true });
  });

  it("finishes with the reply, or with the error's reason, and settles unfinished steps", () => {
    const running = run([
      { turnId: "t1", kind: "start", startedAt: "x" },
      { turnId: "t1", kind: "step", step: { id: "s1", tool: "recall", label: "Searching memory", status: "running" } },
    ]).turn;
    const done = applyTurnEvent(running, { turnId: "t1", kind: "done", status: "done", reply: "Found it." }, 5).turn!;
    expect(done).toMatchObject({ status: "done", reply: "Found it." });
    const failed = applyTurnEvent(running, { turnId: "t1", kind: "error", error: "The provider is overloaded." }, 5).turn!;
    expect(failed).toMatchObject({ status: "error", error: "The provider is overloaded." });
    expect(failed.steps[0]!.status).toBe("error");
  });

  it("follows a turn it hadn't seen (another tab), but not over a running one", () => {
    const joined = applyTurnEvent(null, { turnId: "t9", kind: "text", delta: "Hi", at: 4 }, 1);
    expect(joined.turn?.id).toBe("t9");
    expect(joined.resync).toBe(true);
    const mine = fromSnapshot(snap(), 0);
    expect(applyTurnEvent(mine, { turnId: "t9", kind: "start", startedAt: "x" }, 1)).toEqual({ turn: mine, resync: false });
    expect(applyTurnEvent(null, { turnId: "t9", kind: "done", status: "done", reply: "x" }, 1).turn).toBeNull();
  });

  it("merges polled snapshots, counting progress only when something changed", () => {
    const t = fromSnapshot(snap({ text: "Hel" }), 0);
    expect(mergeSnapshot(t, snap({ text: "Hel" }), 50).lastProgressAt).toBe(0);
    expect(mergeSnapshot(t, snap({ text: "Hello" }), 50)).toMatchObject({ text: "Hello", lastProgressAt: 50 });
    // Finished: the server clears the live text; keep ours until the stored reply shows.
    expect(mergeSnapshot(t, snap({ status: "done", reply: "Hello.", text: "" }), 60)).toMatchObject({ status: "done", reply: "Hello.", text: "Hel" });
  });
});

describe("labels and timings", () => {
  it("formats step durations", () => {
    expect(formatMs(412)).toBe("0.4 s");
    expect(formatMs(2350)).toBe("2.4 s");
    expect(formatMs(12_400)).toBe("12 s");
    expect(formatMs(65_000)).toBe("1 m 5 s");
    expect(formatMs(undefined)).toBe("");
  });

  it("sums a folded step list", () => {
    expect(stepsSummary([{ ms: 400 }, { ms: 800 }])).toBe("2 steps · 1.2 s");
    expect(stepsSummary([{}])).toBe("1 step");
  });

  it("says where a turn is", () => {
    const t = fromSnapshot(snap(), 0);
    expect(turnHeadline(t)).toBe("Thinking…");
    expect(turnHeadline({ ...t, steps: [{ id: "a", tool: "remember", label: "Saving a memory", status: "running" }] })).toBe("Saving a memory…");
    expect(turnHeadline({ ...t, steps: [{ id: "a", tool: "remember", label: "Saving a memory", status: "ok" }] })).toBe("Working on it…");
    expect(turnHeadline({ ...t, text: "Sure" })).toBe("Writing…");
    expect(turnHeadline({ ...t, status: "error" })).toBe("Couldn't finish");
  });
});

describe("live connection", () => {
  it("backs off 1 s, 2 s, 4 s … up to a minute", () => {
    expect([1, 2, 3, 4, 10].map(nextRetryDelay)).toEqual([1000, 2000, 4000, 8000, 60_000]);
  });

  it("says Live, Connecting/Reconnecting, then Polling after a few failures", () => {
    expect(statusAfter(0, false)).toBe("live");
    expect(statusAfter(1, false)).toBe("connecting");
    expect(statusAfter(1, true)).toBe("reconnecting");
    expect(statusAfter(FAILURES_BEFORE_POLLING, true)).toBe("polling");
  });
});

describe("pendingArrived (the sent message stays until it's stored)", () => {
  const at = Date.parse("2027-01-02T10:00:00Z");
  const msg = (role: string, content: string, iso: string) => ({ role, content, createdAt: iso });
  it("waits for a stored user message with the sent text, created around the send", () => {
    const p = { text: "check my attendance", photos: 0, at };
    expect(pendingArrived([], p)).toBe(false);
    expect(pendingArrived([msg("user", "check my attendance", "2027-01-01T09:00:00Z")], p)).toBe(false); // an old identical message
    expect(pendingArrived([msg("assistant", "check my attendance", "2027-01-02T10:00:01Z")], p)).toBe(false);
    expect(pendingArrived([msg("user", "check my attendance", "2027-01-02T10:00:01Z")], p)).toBe(true);
    expect(pendingArrived([msg("user", "[photo] check my attendance\n[photo: a screenshot]", "2027-01-02T10:00:02Z")], p)).toBe(true);
  });
  it("a photos-only send matches any user message from that moment", () => {
    expect(pendingArrived([msg("user", "[photo]", "2027-01-02T10:00:02Z")], { text: "", photos: 1, at })).toBe(true);
  });
});
