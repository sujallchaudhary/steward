import { describe, expect, it } from "vitest";
import type { ModelConnection, ModelsView } from "../src/lib/api.ts";
import { CHATGPT_USAGE_URL, PLAN_TEXT, callbackProblem, pendingWelcome, planState, selectedPlan, signedInSince } from "../src/lib/chatgpt.ts";
import { STATUS_TEXT, formatPrice, needsAttention, priceSentence } from "../src/lib/models.ts";

const conn = (o: Partial<ModelConnection> = {}): ModelConnection => ({
  id: "c1",
  provider: "chatgpt",
  label: "ChatGPT (owner@example.com)",
  status: "ok",
  models: [],
  modelsSource: "account",
  fields: {},
  hasKey: true,
  lockedByEnv: false,
  plan: { signedIn: true, email: "owner@example.com", planUsage: true, limited: false, welcomePending: false },
  ...o,
});
const view = (c: ModelConnection | null, selected = true): ModelsView => ({
  connections: c ? [c] : [],
  selection: c && selected ? { connectionId: c.id, model: "gpt-6.2-sol", fastModel: "gpt-6-luna" } : null,
  decisions: { source: "auto", naceConfigured: false, active: "x" },
});

describe("pasted callback check", () => {
  it("accepts the return address (127.0.0.1 or localhost, port 1455)", () => {
    expect(callbackProblem("http://127.0.0.1:1455/auth/callback?code=abc&state=xyz&client_id=oaiapp_1")).toBeNull();
    expect(callbackProblem("  http://localhost:1455/auth/callback?code=abc&state=xyz ")).toBeNull();
  });
  it.each([
    ["", /Paste the address/],
    ["not a url", /isn't a web address/],
    ["https://127.0.0.1:1455/auth/callback?code=a&state=b", /isn't the address/],
    ["http://127.0.0.1:8080/auth/callback?code=a&state=b", /isn't the address/],
    ["http://example.com:1455/auth/callback?code=a&state=b", /isn't the address/],
    ["http://127.0.0.1:1455/callback?code=a&state=b", /doesn't look like/],
    ["http://127.0.0.1:1455/auth/callback?error=access_denied&state=b", /cancelled/],
    ["http://127.0.0.1:1455/auth/callback?code=a", /missing part/],
    ["http://127.0.0.1:1455/auth/callback?state=b", /no sign-in code/],
  ])("%j → %s", (raw, msg) => {
    expect(callbackProblem(raw)).toMatch(msg);
  });
});

describe("composer line and welcome", () => {
  it("shows only when the selection runs on the ChatGPT plan", () => {
    expect(planState(view(conn()))).toBe("using");
    expect(planState(view(conn(), false))).toBeNull();
    expect(planState(view(conn({ provider: "openai", plan: undefined })))).toBeNull();
    expect(planState(undefined)).toBeNull();
    expect(selectedPlan(view(conn()))?.id).toBe("c1");
  });
  it("limit, signed out and disabled states", () => {
    expect(planState(view(conn({ status: "usage_limit", plan: { signedIn: true, planUsage: true, limited: true, welcomePending: false } })))).toBe("limited");
    expect(planState(view(conn({ status: "needs_signin", plan: { signedIn: false, planUsage: false, limited: false, welcomePending: false } })))).toBe("signed_out");
    expect(planState(view(conn({ status: "error", plan: { signedIn: true, planUsage: false, limited: false, welcomePending: false } })))).toBe("disabled");
    expect(PLAN_TEXT.using).toBe("Using ChatGPT plan");
    expect(PLAN_TEXT.limited).toBe("Usage limit reached");
    expect(CHATGPT_USAGE_URL).toBe("https://chatgpt.com/settings/usage");
  });
  it("the welcome shows for a pending connection only", () => {
    expect(pendingWelcome(view(conn()))).toBeUndefined();
    expect(pendingWelcome(view(conn({ plan: { signedIn: true, planUsage: true, limited: false, welcomePending: true } })))?.id).toBe("c1");
  });
  it("notices a sign-in that finished by itself after the start", () => {
    const at = Date.parse("2027-01-02T10:00:00Z");
    expect(signedInSince(view(conn({ checkedAt: "2027-01-02T10:00:05Z" })), at)?.id).toBe("c1");
    expect(signedInSince(view(conn({ checkedAt: "2027-01-02T09:59:00Z" })), at)).toBeUndefined();
    expect(signedInSince(view(conn({ checkedAt: "2027-01-02T10:00:05Z", plan: { signedIn: false, planUsage: false, limited: false, welcomePending: false } })), at)).toBeUndefined();
  });
});

describe("plan usage vs prices", () => {
  it("plan models show 'Your plan', not Free or a price", () => {
    expect(formatPrice({ input: 0, output: 0 }, undefined, true)).toBe("Your plan");
    expect(formatPrice({ input: 0, output: 0 })).toBe("Free");
    expect(priceSentence({ input: 0, output: 0 }, undefined, true)).toMatch(/ChatGPT plan/);
  });
  it("status texts for the new states", () => {
    expect(STATUS_TEXT.usage_limit.text).toBe("Usage limit reached");
    expect(STATUS_TEXT.needs_signin.text).toBe("Signed out");
    expect(needsAttention(conn({ status: "needs_signin" }))).toBe(true);
    expect(needsAttention(conn({ status: "usage_limit" }))).toBe(false);
  });
});
