import { type DB, appendMessage, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTools } from "../src/index.ts";

let db: DB;
let close: () => Promise<void>;
let now = new Date("2026-11-10T10:00:00Z");
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

const run = (name: string, input: unknown) => {
  const t = buildTools({ db, now: () => now }).find((x) => x.name === name) as unknown as { run: (i: unknown) => Promise<string> };
  return t.run(input);
};

describe("second brain tools", () => {
  it("saves an idea grounded in the user's words and recalls it a month later", async () => {
    await appendMessage(db, "user", "Random thought: an AI tutor that teaches kids maths through stories. I decided to start with Hindi because my nephew speaks it.", undefined, now);
    await expect(run("save_note", { kind: "idea", title: "x", source_quote: "something I never said" })).rejects.toThrow(/verbatim/);
    const saved = await run("save_note", {
      kind: "idea",
      title: "AI tutor teaching maths through stories",
      body: "Story-based maths for kids",
      tags: ["ai", "education"],
      source_quote: "an AI tutor that teaches kids maths through stories",
    });
    expect(saved).toMatch(/Saved idea/);
    await run("save_note", {
      kind: "decision",
      title: "AI tutor: start with Hindi",
      rationale: "My nephew speaks it, so there's an easy first tester",
      tags: ["ai"],
      source_quote: "I decided to start with Hindi",
    });

    now = new Date("2026-12-16T10:00:00Z"); // a month later
    const recalled = await run("recall", { query: "AI tutor", from: "2026-11-01", to: "2026-11-30" });
    expect(recalled).toContain("AI tutor teaching maths through stories");
    expect(recalled).toContain("why: My nephew speaks it");
    expect(recalled).toContain("chat (user)"); // the original conversation too
    expect(await run("recall", { query: "tutor", kinds: ["decision"] })).not.toContain("• idea");
  });
});
