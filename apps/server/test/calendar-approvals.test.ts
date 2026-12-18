import { type DB, proposeApproval } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decide } from "../src/approvals.ts";
import { CALENDAR_WRITE_SCOPE, type CalendarApi, stewardEventInfo, syncCalendarNow } from "../src/integrations/google.ts";
import { IntegrationStore } from "../src/integrations/store.ts";

let db: DB;
let close: () => Promise<void>;
let store: IntegrationStore;
const google = { clientId: "cid", clientSecret: "secret", publicUrl: "https://steward.example.com" };
const now = new Date("2026-12-17T03:30:00Z");

/** A fake Calendar API: remembers what was asked, knows one Steward event and one of the user's own. */
type Call = { op: string; params: Record<string, unknown> };
let calls: Call[];
const existing: Record<string, { summary: string; extendedProperties?: { private: Record<string, string> } }> = {
  mine: { summary: "🎯 Deep work", extendedProperties: { private: { steward: "focus" } } },
  theirs: { summary: "Board meeting" },
};
const fake = {
  events: {
    insert: async (params: Record<string, unknown>) => (calls.push({ op: "insert", params }), { data: { id: "new1" } }),
    get: async (params: { eventId: string }) => {
      calls.push({ op: "get", params });
      const e = existing[params.eventId];
      if (!e) throw Object.assign(new Error("Not Found"), { code: 404 });
      return { data: { id: params.eventId, status: "confirmed", ...e } };
    },
    patch: async (params: Record<string, unknown>) => (calls.push({ op: "patch", params }), { data: {} }),
    delete: async (params: Record<string, unknown>) => (calls.push({ op: "delete", params }), { data: {} }),
  },
} as unknown as CalendarApi;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  store = new IntegrationStore(db, "s".repeat(40));
});
afterAll(() => close());
beforeEach(async () => {
  calls = [];
  // Connected with the write scope, but no refresh token: the post-write resync is a harmless no-op.
  await store.save("google", { status: "connected", meta: { scopes: [CALENDAR_WRITE_SCOPE] } });
});

const approve = (id: string) => decide({ db, google, store, calendarApi: fake, now: () => now })(id, "approve");

describe("calendar executors", () => {
  it("inserts an approved event tagged as created by Steward", async () => {
    const a = await proposeApproval(db, { kind: "calendar_event", summary: "Dentist", payload: { event: { title: "Dentist", start: "2026-12-18T10:30:00.000Z", end: "2026-12-18T11:30:00.000Z", location: "Dr Rao" } } }, now);
    expect(calls).toEqual([]); // proposing writes nothing
    const done = await approve(a.id);
    expect(done.status).toBe("executed");
    expect(done.result).toMatch(/Added "Dentist"/);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      op: "insert",
      params: {
        calendarId: "primary",
        requestBody: {
          summary: "Dentist",
          location: "Dr Rao",
          start: { dateTime: "2026-12-18T10:30:00.000Z" },
          extendedProperties: { private: { steward: "event", approval: a.id } },
        },
      },
    });
  });

  it("fails clearly without the write scope", async () => {
    await store.save("google", { meta: { scopes: [] } });
    const a = await proposeApproval(db, { kind: "calendar_event", summary: "x", payload: { event: { title: "x", start: "2026-12-18T10:30:00Z", end: "2026-12-18T11:30:00Z" } } }, now);
    const done = await approve(a.id);
    expect(done.status).toBe("failed");
    expect(done.result).toMatch(/Enable time-blocking/);
    expect(calls).toEqual([]);
  });

  it("moves and deletes only Steward-created events, re-checking the tag at execution", async () => {
    const move = await proposeApproval(db, { kind: "calendar_change", summary: "m", payload: { change: { calendarId: "primary", eventId: "mine", action: "move", start: "2026-12-18T08:30:00.000Z", end: "2026-12-18T09:30:00.000Z" } } }, now);
    expect((await approve(move.id)).status).toBe("executed");
    expect(calls.map((c) => c.op)).toEqual(["get", "patch"]);
    expect(calls[1]!.params).toMatchObject({ eventId: "mine", requestBody: { start: { dateTime: "2026-12-18T08:30:00.000Z" } } });

    calls = [];
    const del = await proposeApproval(db, { kind: "calendar_change", summary: "d", payload: { change: { calendarId: "primary", eventId: "theirs", action: "delete" } } }, now);
    const refused = await approve(del.id);
    expect(refused.status).toBe("failed");
    expect(refused.result).toMatch(/wasn't created by Steward/);
    expect(calls.map((c) => c.op)).toEqual(["get"]); // never deleted

    expect(await stewardEventInfo(google, store, "primary", "mine", fake)).toEqual({ stewardCreated: true });
    expect(await stewardEventInfo(google, store, "primary", "theirs", fake)).toEqual({ stewardCreated: false });
    expect(await stewardEventInfo(google, store, "primary", "missing", fake)).toBeNull();
  });

  it("sync explains when Google isn't connected", async () => {
    await store.remove("google");
    expect(await syncCalendarNow(google, store, db, now)).toMatchObject({ ok: false, reason: expect.stringMatching(/isn't connected/) });
    expect(await syncCalendarNow({ publicUrl: "x" }, store, db, now)).toMatchObject({ ok: false, reason: expect.stringMatching(/isn't set up/) });
  });
});
