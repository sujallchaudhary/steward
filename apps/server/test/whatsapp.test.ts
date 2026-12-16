import { type DB, matters, updateProfile, whatsappAuth } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RuntimeConfig } from "../src/config.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { clearPgAuthState, usePgAuthState } from "../src/integrations/whatsapp-auth.ts";
import { WhatsAppRuntime } from "../src/whatsapp.ts";

let db: DB;
let close: () => Promise<void>;
const SECRET = "w".repeat(40);
const OWNER = "919876543210";

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

describe("whatsapp session store", () => {
  it("round-trips creds and Signal keys (Buffers intact), encrypted at rest", async () => {
    const a = await usePgAuthState(db, SECRET);
    expect(a.state.creds.registered).toBe(false);
    await a.saveCreds();
    await a.state.keys.set({ session: { "123.0": new Uint8Array([1, 2, 3]) }, "pre-key": { "7": { public: Buffer.from("pub"), private: Buffer.from("priv") } } });
    const rows = await db.select().from(whatsappAuth);
    expect(rows.map((r) => r.id).sort()).toEqual(["creds", "pre-key:7", "session:123.0"]);
    expect(JSON.stringify(rows)).not.toContain("priv"); // encrypted

    const b = await usePgAuthState(db, SECRET);
    expect(Buffer.from(b.state.creds.noiseKey.public).equals(Buffer.from(a.state.creds.noiseKey.public))).toBe(true);
    const got = await b.state.keys.get("pre-key", ["7", "8"]);
    expect(Buffer.from(got["7"]!.private).toString()).toBe("priv");
    expect(got["8"]).toBeUndefined();
    await b.state.keys.set({ "pre-key": { "7": null } });
    expect(await b.state.keys.get("pre-key", ["7"])).toEqual({});
    await clearPgAuthState(db);
    expect(await db.select().from(whatsappAuth)).toEqual([]);
  });
});

describe("whatsapp runtime", () => {
  let sent: Array<{ to: string; text: string }>;
  let agent: string[];
  let rt: WhatsAppRuntime;

  const fakeSock = {
    user: { id: "447700900123:5@s.whatsapp.net" },
    sendMessage: async (to: string, c: { text: string }) => {
      sent.push({ to, text: c.text });
      return undefined;
    },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
    signalRepository: { lidMapping: { getPNForLID: async (lid: string) => (lid === "555@lid" ? `${OWNER}@s.whatsapp.net` : null) } },
  };
  const msg = (remoteJid: string, text: string, extra: Record<string, unknown> = {}) => ({
    key: { remoteJid, fromMe: false, id: Math.random().toString(36), ...extra },
    message: { conversation: text },
  });
  // The socket is private; tests drive the message path directly.
  const handle = (m: unknown) => (rt as unknown as { handle(s: unknown, m: unknown): Promise<void> }).handle(fakeSock, m);

  beforeEach(async () => {
    sent = [];
    agent = [];
    const config = await RuntimeConfig.load(new IntegrationStore(db, SECRET), {});
    await config.update("whatsapp", { enabled: "on", ownerNumber: "+91 98765 43210" });
    rt = new WhatsAppRuntime({
      db,
      secret: SECRET,
      config,
      log: pino({ level: "silent" }),
      onText: async (t) => {
        agent.push(t);
        return `echo: ${t}`;
      },
      loginLink: async () => "https://steward.example.com/auth/callback?token=x",
      buttons: { db, tz: async () => "Asia/Kolkata" },
    });
    Object.assign(rt, { sock: fakeSock, state: "open" });
  });

  it("answers only the owner's number, including chats addressed by LID", async () => {
    await handle(msg("447700900999@s.whatsapp.net", "hi, I'm a stranger"));
    await handle(msg("120363000000@g.us", "group chatter"));
    expect(agent).toEqual([]);
    expect(sent).toEqual([]);

    await handle(msg(`${OWNER}@s.whatsapp.net`, "what's next?"));
    await handle(msg("555@lid", "via lid lookup"));
    await handle(msg("777@lid", "via alt jid", { remoteJidAlt: `${OWNER}@s.whatsapp.net` }));
    expect(agent).toEqual(["what's next?", "via lid lookup", "via alt jid"]);
    expect(sent.map((s) => s.to)).toEqual([`${OWNER}@s.whatsapp.net`, "555@lid", "777@lid"]); // replies go to the same chat
  });

  it("turns buttons into numbered options and runs the picked one", async () => {
    const [m] = await db.insert(matters).values({ key: "test:1", type: "drift", summary: "Drifting?", evidenceHash: "h" }).returning();
    const ref = m!.id.slice(0, 8);
    expect(await rt.send("You've been on YouTube a while.", [[{ text: "☕ It's a break", data: `m:${ref}:break` }, { text: "👍 Fine", data: `m:${ref}:ok` }]])).toBe(true);
    expect(sent[0]!.text).toContain("1. ☕ It's a break\n2. 👍 Fine");

    await handle(msg(`${OWNER}@s.whatsapp.net`, "2"));
    expect(sent.at(-1)!.text).toBe("👍");
    expect(agent).toEqual([]); // handled as a button, not sent to the agent
    const [after] = await db.select().from(matters);
    expect(after!.state).toBe("resolved");

    await handle(msg(`${OWNER}@s.whatsapp.net`, "2")); // each option runs once
    expect(sent.at(-1)!.text).toBe("Already done.");
    await handle(msg(`${OWNER}@s.whatsapp.net`, "thanks")); // any other message ends the menu
    await handle(msg(`${OWNER}@s.whatsapp.net`, "1"));
    expect(agent).toEqual(["thanks", "1"]);
  });

  it("continues the numbering across menus sent close together", async () => {
    await rt.send("Remember A?", [[{ text: "✅ Keep", data: "i:aaaaaaaa:yes" }, { text: "✖ Not right", data: "i:aaaaaaaa:no" }]]);
    await rt.send("Remember B?", [[{ text: "✅ Keep", data: "i:bbbbbbbb:yes" }, { text: "✖ Not right", data: "i:bbbbbbbb:no" }]]);
    expect(sent[1]!.text).toContain("3. ✅ Keep\n4. ✖ Not right");
  });

  it("handles /login and /help without the agent", async () => {
    await handle(msg(`${OWNER}@s.whatsapp.net`, "/login"));
    await handle(msg(`${OWNER}@s.whatsapp.net`, "/help"));
    expect(sent[0]!.text).toContain("https://steward.example.com/auth/callback");
    expect(sent[1]!.text).toContain("reply with the number");
    expect(agent).toEqual([]);
  });

  it("won't send when not connected", async () => {
    Object.assign(rt, { sock: undefined, state: "unlinked" });
    expect(await rt.send("hello")).toBe(false);
  });
});
