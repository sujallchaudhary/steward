import { type DB, buildDayContext, createPerson, detectMatters, matters, resolvePerson, updateProfile, upsertCalendarEvents, upsertMatter } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { eq } from "drizzle-orm";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleButton } from "../src/buttons.ts";
import { createHttpApp, createLoginLink } from "../src/http.ts";
import { RuntimeConfig } from "../src/config.ts";
import { toAttendees, toEvent } from "../src/integrations/google.ts";
import { IntegrationStore } from "../src/integrations/store.ts";

let db: DB;
let close: () => Promise<void>;
const TZ = "Asia/Kolkata";
const at = (local: string) => new Date(`${local}+05:30`);
const NOW = at("2026-12-19T10:00");
const SECRET = "s".repeat(40);

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: TZ });
});
afterEach(() => close());

describe("Google attendees", () => {
  it("keeps invitees, never the user's own address; marks same-domain colleagues and skips rooms", () => {
    const a = toAttendees([
      { email: "me@mine.io", self: true, responseStatus: "declined", organizer: true },
      { email: "Priya@Acme.com", displayName: "Priya Sharma", responseStatus: "accepted" },
      { email: "dev@mine.io", responseStatus: "needsAction" },
      { email: "room-1@resource.calendar.google.com", resource: true },
    ]);
    expect(a).toEqual([
      { self: true, responseStatus: "declined" },
      { email: "priya@acme.com", name: "Priya Sharma", responseStatus: "accepted" },
      { email: "dev@mine.io", internal: true, responseStatus: "needsAction" },
    ]);
    expect(JSON.stringify(a)).not.toContain("me@mine.io");
    expect(toAttendees(undefined)).toBeNull();
    const ev = toEvent("primary", { id: "e1", start: { dateTime: "2026-12-19T10:00:00Z" }, end: { dateTime: "2026-12-19T10:30:00Z" }, attendees: [{ email: "x@y.com" }] });
    expect(ev!.attendees).toEqual([{ email: "x@y.com" }]);
  });
});

describe("keep-in-touch buttons (pp:)", () => {
  async function nudge() {
    const p = await createPerson(db, { name: "Mom", cadence: "weekly" }, at("2026-12-01T10:00"));
    const c = (await detectMatters(db, await buildDayContext(db, NOW))).find((x) => x.type === "keep_in_touch")!;
    const { matter } = await upsertMatter(db, c, NOW);
    return { p, ref: matter.id.slice(0, 8), id: matter.id };
  }
  const deps = () => ({ db, tz: async () => TZ });

  it("Done logs contact now and resolves the nudge", async () => {
    const { ref, id } = await nudge();
    expect((await handleButton(deps(), `pp:${ref}:done`, NOW)).toast).toBe("✅ Logged: in touch with Mom");
    expect((await resolvePerson(db, "Mom")).lastContactAt).toEqual(NOW);
    expect((await resolvePerson(db, "Mom")).lastContactSource).toBe("nudge");
    const [m] = await db.select().from(matters).where(eq(matters.id, id));
    expect(m!.state).toBe("resolved");
  });

  it("Snooze 1 week and Not useful", async () => {
    const { ref, id } = await nudge();
    expect((await handleButton(deps(), `pp:${ref}:snooze`, NOW)).toast).toMatch(/a week/);
    let [m] = await db.select().from(matters).where(eq(matters.id, id));
    expect(m!.snoozedUntil).toEqual(new Date(NOW.getTime() + 7 * 86_400_000));
    expect((await handleButton(deps(), `pp:${ref}:no`, NOW)).toast).toBe("Got it, fewer of these");
    [m] = await db.select().from(matters).where(eq(matters.id, id));
    expect(m!.state).toBe("dismissed");
    expect(m!.feedback).toBe("not_useful");
  });
});

describe("people API", () => {
  async function setup() {
    const store = new IntegrationStore(db, SECRET);
    const app = createHttpApp({
      db,
      env: { APP_SECRET: SECRET, PUBLIC_URL: "https://steward.example.com" },
      config: await RuntimeConfig.load(store, {}),
      store,
      google: { publicUrl: "https://steward.example.com" },
      log: pino({ level: "silent" }),
      now: () => NOW,
    });
    const link = await createLoginLink(db, "https://steward.example.com", NOW);
    const res = await app.request(link.replace("https://steward.example.com", ""));
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    const req = async (path: string, method = "GET", body?: unknown) => {
      const r = await app.request(path, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> & Array<Record<string, unknown>> };
    };
    return req;
  }

  it("creates, edits, logs contact, archives; bad input is a 400", async () => {
    const req = await setup();
    const created = await req("/api/people", "POST", { name: "Priya", cadence: 14, birthday: "March 4", emails: ["priya@acme.com"] });
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    expect((await req("/api/people", "POST", { name: "Bad", birthday: "someday" })).status).toBe(400);
    expect((await req(`/api/people/${id}`, "PATCH", { relationship: "client" })).json.relationship).toBe("client");
    expect((await req(`/api/people/${id}/contact`, "POST", {})).json.lastContactSource).toBe("dashboard");
    const list = await req("/api/people");
    expect(list.json).toHaveLength(1);
    expect(list.json[0]).toMatchObject({ name: "Priya", cadenceDays: 14, openPromises: 0, overdueDays: -14, nextBirthday: { date: "2027-03-04" } });
    expect((await req(`/api/people/${id}`)).json.person).toMatchObject({ relationship: "client" });
    await req(`/api/people/${id}/archive`, "POST", {});
    expect((await req("/api/people")).json).toHaveLength(0);
    expect((await req("/api/people?all=1")).json).toHaveLength(1);
  });

  it("lists upcoming meetings with matched people, and saves the meeting prep settings", async () => {
    const req = await setup();
    await createPerson(db, { name: "Priya", emails: ["priya@acme.com"] }, NOW);
    await upsertCalendarEvents(db, [
      { id: "primary:m1", calendarId: "primary", summary: "Pilot review", start: at("2026-12-19T15:00"), end: at("2026-12-19T15:30"), attendees: [{ self: true }, { email: "priya@acme.com" }, { email: "x@acme.com" }] },
      { id: "primary:solo", calendarId: "primary", summary: "Focus", start: at("2026-12-19T16:00"), end: at("2026-12-19T17:00"), attendees: null },
    ]);
    const up = await req("/api/meetings/upcoming");
    const meetings = up.json.meetings as Array<{ id: string; summary: string; attendees: Array<{ personId: string | null; name: string | null }>; brief: unknown }>;
    expect(meetings.map((m) => m.summary)).toEqual(["Pilot review"]);
    expect(meetings[0]!.attendees.map((a) => a.name)).toEqual(["Priya", null]);
    expect(meetings[0]!.brief).toBeNull();
    expect(up.json.prepMinutes).toBe(30);
    const facts = await req(`/api/meetings/${meetings[0]!.id}/facts`);
    expect(facts.json.companyDomains).toEqual(["acme.com"]);

    expect((await req("/api/settings", "PATCH", { settings: { meetingPrepMinutes: 15, meetingPrepWeb: false } })).status).toBe(200);
    expect((await req("/api/settings", "PATCH", { settings: { meetingPrepMinutes: 999 } })).status).toBe(400);
    const s = await req("/api/settings");
    expect(s.json.settings).toMatchObject({ meetingPrepMinutes: 15, meetingPrepWeb: false });
  });
});
