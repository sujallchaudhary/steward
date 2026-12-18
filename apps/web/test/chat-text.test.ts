import { describe, expect, it } from "vitest";
import { toChatMarkdown } from "../src/lib/chat-text.ts";

describe("toChatMarkdown", () => {
  it("turns Telegram-style replies into markdown lists and line breaks", () => {
    const text = "Good morning. Moderate day.\nFocus:\n• Write the proposal\n• Send slides\nHeads-up: 2 hours free.\n👍 or tell me what to change.";
    expect(toChatMarkdown(text)).toBe(
      "Good morning. Moderate day.  \nFocus:\n\n- Write the proposal\n- Send slides\n\nHeads-up: 2 hours free.  \n👍 or tell me what to change.",
    );
  });

  it("normalises numbered lists and leaves code and plain paragraphs alone", () => {
    expect(toChatMarkdown("Options:\n1) Write\n2) Rest")).toBe("Options:\n\n1. Write\n2. Rest");
    expect(toChatMarkdown("```\n• not a bullet\nline\n```")).toBe("```\n• not a bullet\nline\n```");
    expect(toChatMarkdown("One line.")).toBe("One line.");
    expect(toChatMarkdown("Para one.\n\nPara two.")).toBe("Para one.\n\nPara two.");
  });
});

describe("toChatMarkdown: bullets on one line", () => {
  it("splits inline bullets into a list", () => {
    expect(toChatMarkdown("• CGPA: 9.37 • Rank 9 overall • Sem 1: 9.00 SGPA\nIt's late.")).toBe("- CGPA: 9.37\n- Rank 9 overall\n- Sem 1: 9.00 SGPA\n\nIt's late.");
    expect(toChatMarkdown("Results: • CGPA 9.37 • Rank 9")).toBe("Results:\n\n- CGPA 9.37\n- Rank 9");
    expect(toChatMarkdown("Plan · then rest")).toBe("Plan · then rest"); // one separator: just prose
  });
});
