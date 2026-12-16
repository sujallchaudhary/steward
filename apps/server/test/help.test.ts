import { describe, expect, it } from "vitest";
import { helpText, parseHelp } from "../src/help.ts";

describe("help", () => {
  it("recognises help requests and topics, and nothing else", () => {
    expect(parseHelp("/help")).toBe("");
    expect(parseHelp("help")).toBe("");
    expect(parseHelp("/help learn")).toBe("learn");
    expect(parseHelp("/help@steward_bot calendar")).toBe("calendar");
    expect(parseHelp("help me plan my day")).toBeNull(); // a real request goes to the agent
    expect(parseHelp("/start")).toBeNull();
  });

  it("gives each channel its own shortcuts and per-topic examples", () => {
    expect(helpText("telegram")).toContain("/focus 90m");
    expect(helpText("whatsapp")).toContain("reply with the number");
    expect(helpText("dashboard")).not.toContain("/focus");
    expect(helpText("telegram", "learn")).toMatch(/^Learning\n• /);
    expect(helpText("telegram", "scheduling")).toMatch(/^Planning your day/); // alias
    expect(helpText("telegram", "nonsense")).toMatch(/don't have a help topic called "nonsense"/);
    for (const t of ["plan", "learn", "memory", "calendar", "track", "voice", "system"]) expect(helpText("dashboard")).toContain(`/help ${t}`);
  });
});
