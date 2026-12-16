import { describe, expect, it } from "vitest";
import { type PaceSample, paceFor, paceFromSamples, paceLine, workType } from "../src/planning/pace.ts";

const sample = (ratio: number, title: string, extra: Partial<PaceSample> = {}): PaceSample => ({ ratio, title, kind: "task", energy: null, goalId: null, ...extra });

describe("work type", () => {
  it("reads the type of work from plain keywords in the title", () => {
    expect(workType("Write the Q3 proposal")).toBe("writing");
    expect(workType("Review the draft from Sam")).toBe("review");
    expect(workType("Fix login bug")).toBe("coding");
    expect(workType("Pay electricity bill")).toBe("admin");
    expect(workType("Reply to Priya's email")).toBe("messages");
    expect(workType("Think about life")).toBeNull();
  });
});

describe("pace per type of work", () => {
  it("trusts estimates until there are 3 samples, and keeps no buckets", () => {
    expect(paceFromSamples([])).toEqual({ multiplier: 1, samples: 0 });
    expect(paceFromSamples([sample(2, "Write a"), sample(2, "Write b")])).toEqual({ multiplier: 1, samples: 2 });
  });

  it("learns a bucket only with 3+ samples of its own, shrunk toward the global pace", () => {
    const pace = paceFromSamples([
      sample(2, "Write the blog post"),
      sample(2, "Draft the newsletter"),
      sample(2, "Write the essay"),
      sample(1, "Pay the bill"),
      sample(1, "Renew passport"),
      sample(1, "Fix the bug"),
      sample(1, "Deploy the api"),
    ]);
    expect(pace.multiplier).toBe(1);
    const writing = pace.buckets?.find((b) => b.key === "type:writing");
    // (3 × 2.0 + 2 × 1.0) / 5 = 1.6: three slow essays move it, but not all the way.
    expect(writing).toMatchObject({ label: "writing", multiplier: 1.6, samples: 3 });
    // Two coding tasks and two admin tasks aren't enough for a bucket of their own.
    expect(pace.buckets?.some((b) => b.key === "type:coding" || b.key === "type:admin")).toBe(false);
    // "kind:task" holds every sample: it adds nothing over the global pace.
    expect(pace.buckets?.some((b) => b.key === "kind:task")).toBe(false);

    expect(paceFor({ title: "Write the launch post", kind: "task" }, pace)).toMatchObject({ multiplier: 1.6, bucket: { key: "type:writing" } });
    expect(paceFor({ title: "Fix the tests", kind: "task" }, pace)).toEqual({ multiplier: 1 }); // falls back to global
    expect(paceLine(writing!)).toBe("writing takes you 1.6× longer than you estimate");
  });

  it("picks the most specific reliable bucket: type, then goal, then energy, then kind", () => {
    const goal = { goalId: "g1", goalTitle: "Launch" };
    const pace = paceFromSamples([
      sample(1.5, "Untitled a", { ...goal, energy: "high" }),
      sample(1.5, "Untitled b", { ...goal, energy: "high" }),
      sample(1.5, "Untitled c", { ...goal, energy: "high" }),
      sample(0.8, "Call mum", { kind: "follow_up", energy: "low" }),
      sample(0.8, "Call bank", { kind: "follow_up", energy: "low" }),
      sample(0.8, "Text Sam", { kind: "follow_up", energy: "low" }),
    ]);
    // A goal task with no type keyword uses the goal bucket (more specific than energy).
    expect(paceFor({ title: "Something", kind: "task", goalId: "g1", energy: "high" }, pace).bucket?.key).toBe("goal:g1");
    expect(paceFor({ title: "Something", kind: "task", goalId: "g1" }, pace).bucket?.label).toBe("work on “Launch”");
    // High energy without the goal uses the energy bucket.
    expect(paceFor({ title: "Something", kind: "task", energy: "high" }, pace).bucket?.key).toBe("energy:high");
    // Only 2 "messages" samples, so a "call" follow-up falls through to energy, then kind.
    expect(paceFor({ title: "Call the plumber", kind: "follow_up", energy: "low" }, pace).bucket?.key).toBe("energy:low");
    expect(paceFor({ title: "Call the plumber", kind: "follow_up" }, pace).bucket?.key).toBe("kind:follow_up");
    // Nothing matches: the global multiplier.
    expect(paceFor({ title: "Something", kind: "commitment" }, pace)).toEqual({ multiplier: pace.multiplier });
    expect(paceFor(null, pace)).toEqual({ multiplier: pace.multiplier });
  });
});
