/**
 * Dashboard API for People (light CRM) and meeting prep, mounted on the authenticated /api app by
 * http.ts. Everything goes through core/services/people.ts; no model calls here (briefs are
 * prepared by the observer; the dashboard shows the stored one, or the code-built facts).
 */
import {
  type CalendarEvent,
  type DB,
  backfillPeopleFromTasks,
  archivePerson,
  calendarShortId,
  createPerson,
  getProfile,
  matchAttendees,
  listPeople,
  matters,
  meetingFacts,
  meetingPrepMinutes,
  nudges,
  peopleOverview,
  personDossier,
  resolveCalendarEvent,
  touchPerson,
  upcomingMeetings,
  updatePerson,
} from "@steward/core";
import { desc, eq, inArray } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";

type Body = <S extends z.ZodType>(c: Context, schema: S) => Promise<z.infer<S>>;

const personBody = z.object({
  name: z.string().min(1).max(80),
  relationship: z.string().max(120).nullable(),
  notes: z.string().max(2000).nullable(),
  aliases: z.array(z.string().max(80)).max(20),
  emails: z.array(z.string().max(200)).max(20),
  cadence: z.union([z.number().int().min(1).max(730), z.string().max(40)]).nullable(),
  birthday: z.string().max(40).nullable(),
});

/** One upcoming meeting with matched people and the brief, if one was prepared. */
async function meetingJson(db: DB, e: CalendarEvent, people: Awaited<ReturnType<typeof listPeople>>, briefs: Map<string, { state: string; offeredAt: Date | null; message: string | null }>) {
  return {
    id: calendarShortId(e.id),
    summary: e.summary,
    location: e.location,
    start: e.start,
    end: e.end,
    attendees: matchAttendees(people, e.attendees).map(({ attendee, person }) => ({
      name: person?.name ?? attendee.name ?? null,
      email: attendee.email ?? null,
      responseStatus: attendee.responseStatus ?? null,
      internal: Boolean(attendee.internal),
      personId: person?.id ?? null,
    })),
    brief: briefs.get(`meeting_prep:${e.id}`) ?? null,
  };
}

export function mountPeopleRoutes(api: Hono, deps: { db: DB; now: () => Date; body: Body }) {
  const { db, now, body } = deps;
  const tz = async () => (await getProfile(db)).timezone;

  api.get("/people", async (c) => c.json(await peopleOverview(db, now(), await tz(), { includeArchived: Boolean(c.req.query("all")) })));
  api.get("/people/:id", async (c) => {
    const d = await personDossier(db, c.req.param("id"));
    const [summary] = (await peopleOverview(db, now(), await tz(), { includeArchived: true })).filter((p) => p.id === d.person.id);
    return c.json({
      person: summary,
      promises: d.promises.map((t) => ({ id: t.id, title: t.title, kind: t.kind, status: t.status, dueAt: t.dueAt })),
      notes: d.notes.map((n) => ({ id: n.id, title: n.title, kind: n.kind, createdAt: n.createdAt })),
    });
  });
  api.post("/people", async (c) => {
    const b = await body(c, personBody.partial().extend({ name: z.string().min(1).max(80) }));
    return c.json(await createPerson(db, { ...b, source: "dashboard" }, now()), 201);
  });
  api.patch("/people/:id", async (c) => c.json(await updatePerson(db, c.req.param("id"), await body(c, personBody.partial()), now())));
  api.post("/people/:id/archive", async (c) => {
    const { restore } = await body(c, z.object({ restore: z.boolean().optional() }));
    return c.json(await archivePerson(db, c.req.param("id"), now(), restore ?? false));
  });
  api.post("/people/:id/contact", async (c) => c.json(await touchPerson(db, c.req.param("id"), now(), "dashboard")));
  api.post("/people/import-from-promises", async (c) => c.json({ created: await backfillPeopleFromTasks(db, now()) }));

  // Meetings with other people in the next 7 days, with the prepared brief (sent by the observer) when there is one.
  api.get("/meetings/upcoming", async (c) => {
    const at = now();
    const events = await upcomingMeetings(db, at, 7, 12);
    const keys = events.map((e) => `meeting_prep:${e.id}`);
    const briefs = new Map<string, { state: string; offeredAt: Date | null; message: string | null }>();
    if (keys.length) {
      const ms = await db.select().from(matters).where(inArray(matters.key, keys));
      const ns = await db.select().from(nudges).where(inArray(nudges.matterKey, keys)).orderBy(desc(nudges.sentAt));
      for (const m of ms) briefs.set(m.key, { state: m.state, offeredAt: m.offeredAt, message: ns.find((n) => n.matterKey === m.key)?.message ?? m.prepared });
    }
    const list = await listPeople(db);
    const p = await getProfile(db);
    return c.json({
      prepMinutes: meetingPrepMinutes(p.settings),
      prepWeb: p.settings.meetingPrepWeb !== false,
      meetings: await Promise.all(events.map((e) => meetingJson(db, e, list, briefs))),
    });
  });
  // The code-built facts a brief is written from (no model call, no web lookup).
  api.get("/meetings/:id/facts", async (c) => {
    const e = await resolveCalendarEvent(db, c.req.param("id"));
    const f = await meetingFacts(db, e, now());
    const [m] = await db.select().from(matters).where(eq(matters.key, `meeting_prep:${e.id}`));
    return c.json({
      id: calendarShortId(e.id),
      summary: e.summary,
      start: e.start,
      attendees: f.attendees.map((a) => ({
        label: a.label,
        email: a.email,
        internal: a.internal,
        personId: a.person?.id ?? null,
        relationship: a.person?.relationship ?? null,
        lastContactAt: a.person?.lastContactAt ?? null,
        promises: a.promises,
      })),
      notes: f.notes,
      mentions: f.mentions,
      companyDomains: f.companyDomains,
      prepared: m?.prepared ?? null,
    });
  });
}
