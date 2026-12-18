import { type DB, getProfile, getRoutine, pendingMemories, proposeRoutine, remember, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleButton } from "../src/buttons.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { offerMemories } from "../src/jobs.ts";
import { offerRoutines } from "../src/routines.ts";

let db: DB;
let close: () => Promise<void>;
const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-16T15:00:00Z");
const tz = async () => "Asia/Kolkata";
let app: ReturnType<typeof createHttpApp>;
let cookie: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  app = createHttpApp({
    db,
    env: { APP_SECRET: SECRET, PUBLIC_URL: "https://steward.example.com" },
    store: new IntegrationStore(db, SECRET),
    google: { clientId: undefined, clientSecret: undefined, publicUrl: "https://steward.example.com" },
    log: pino({ level: "silent" }),
    now: () => NOW,
  });
  const link = await createLoginLink(db, "https://steward.example.com", NOW);
  cookie = ((await app.request(link.replace("https://steward.example.com", ""))).headers.get("set-cookie") ?? "").split(";")[0]!;
});
afterAll(() => close());

const req = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { cookie, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });

function recorder() {
  const sent: Array<{ text: string; data: string[] }> = [];
  return { sent, notifier: { send: async (text: string, buttons?: Array<Array<{ data: string }>>) => (sent.push({ text, data: buttons?.flat().map((b) => b.data) ?? [] }), 1) } };
}

describe("routine and pattern offers", () => {
  it("offers a learned routine once in the evening; the buttons save or turn it down", async () => {
    const steps = [{ text: "List open invoice tasks", tool: "list_tasks" }];
    const a = (await proposeRoutine(db, { name: "Chase invoices", whenToUse: "When I say invoice day", steps, origin: "detected", quote: "invoices again" }, NOW)).routine;
    const b = (await proposeRoutine(db, { name: "Plan Mondays", steps, origin: "asked" }, NOW)).routine;
    const { sent, notifier } = recorder();
    expect(await offerRoutines({ db, notifier }, NOW)).toBe(1);
    expect(sent[0]!.text).toContain("Chase invoices");
    expect(sent[0]!.text).toContain("1. List open invoice tasks");
    expect(await offerRoutines({ db, notifier }, NOW)).toBe(1); // the next one; the first is never asked twice
    expect(await offerRoutines({ db, notifier }, NOW)).toBe(0);

    expect((await handleButton({ db, tz }, sent[0]!.data[0]!, NOW)).toast).toMatch(/Saved/);
    expect((await handleButton({ db, tz }, sent[1]!.data[1]!, NOW)).toast).toMatch(/won't suggest/i);
    expect((await getRoutine(db, a.id)).status).toBe("active");
    expect(await getRoutine(db, b.id)).toMatchObject({ status: "archived", archivedReason: "rejected" });
  });

  it("offers a picture-of-you hypothesis with its evidence; 'add to Manual' confirms it and writes the manual", async () => {
    await remember(
      db,
      { text: "You overcommit on Mondays", kind: "pattern", source: "user_model", evidence: "Mondays: 2 of 9 priorities done", evidenceItems: [{ id: "day-mon", kind: "metric", text: "Mondays: 2 of 9 priorities done" }] },
      NOW,
    );
    const { sent, notifier } = recorder();
    expect(await offerMemories({ db, notifier }, NOW)).toBe(1);
    expect(sent[0]!.text).toContain("Evidence: Mondays: 2 of 9 priorities done");
    expect(sent[0]!.data).toHaveLength(3);
    expect((await handleButton({ db, tz }, sent[0]!.data[1]!, NOW)).toast).toMatch(/Manual of Me/);
    expect(await pendingMemories(db)).toEqual([]);
    expect((await getProfile(db)).manualMd).toContain("- You overcommit on Mondays");
  });
});

describe("routines + picture API", () => {
  it("lists, edits, archives and restores routines; the picture shows hypotheses with evidence", async () => {
    const list = (await (await req("GET", "/api/routines")).json()) as { active: Array<{ id: string; name: string }>; archived: unknown[] };
    const r = list.active.find((x) => x.name === "Chase invoices")!;
    const edited = await req("PATCH", `/api/routines/${r.id}`, { whenToUse: "First Monday", steps: [{ text: "List tasks", tool: "list_tasks" }, { text: "Remind me" }] });
    expect(await edited.json()).toMatchObject({ whenToUse: "First Monday", steps: [{ text: "List tasks", tool: "list_tasks" }, { text: "Remind me" }] });
    expect((await req("PATCH", `/api/routines/${r.id}`, { steps: [] })).status).toBe(400);
    expect(await (await req("POST", `/api/routines/${r.id}/archive`)).json()).toMatchObject({ status: "archived", archivedReason: "user" });
    expect(await (await req("POST", `/api/routines/${r.id}/restore`)).json()).toMatchObject({ status: "active" });
    expect((await req("POST", `/api/routines/${r.id}/decide`, { decision: "confirm" })).status).toBe(400); // not a proposal

    const picture = (await (await req("GET", "/api/picture")).json()) as { confirmed: Array<{ text: string; inManual: boolean; evidenceItems: unknown[] }> };
    expect(picture.confirmed[0]).toMatchObject({ text: "You overcommit on Mondays", inManual: true, evidenceItems: [{ id: "day-mon" }] });
  });
});
