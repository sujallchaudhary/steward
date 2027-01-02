/**
 * People tools (light personal CRM + meeting prep), backed by core/services/people.ts.
 * Classified in tools.ts: list_people, person and meeting_brief only read; the writes are fine on MCP,
 * except import_birthdays_from_memory (it reads memories, and applying needs the user's own words).
 */
import {
  type PersonSummary,
  applyBirthdayProposals,
  archivePerson,
  birthdayProposals,
  calendarShortId,
  createPerson,
  daysAgoLabel,
  formatBirthday,
  formatCadence,
  getProfile,
  localDate,
  parseUserDateTime,
  peopleOverview,
  personDossier,
  quoteIsFromUser,
  resolveCalendarEvent,
  shortId,
  touchPerson,
  upcomingMeetings,
  updatePerson,
} from "@steward/core";
import { z } from "zod";
import { meetingBriefText } from "./people.ts";
import { type ToolContext, defineTool, guard, ownerMessages, quoteRefusal } from "./tools.ts";

export const PEOPLE_READ_TOOLS = ["list_people", "person", "meeting_brief"] as const;
export const PEOPLE_WRITE_TOOLS = ["add_person", "update_person", "log_contact", "archive_person", "import_birthdays_from_memory"] as const;


export function fmtPerson(p: PersonSummary, now: Date, tz: string): string {
  const bits = [`${shortId(p.id)} · ${p.name}`];
  if (p.aliases.length) bits.push(`aka ${p.aliases.join(", ")}`);
  if (p.relationship) bits.push(p.relationship);
  if (p.cadenceDays) bits.push(`keep in touch ${formatCadence(p.cadenceDays)}`);
  bits.push(p.lastContactAt ? `last contact ${localDate(p.lastContactAt, tz)} (${daysAgoLabel(p.lastContactAt, now, tz)}, ${p.lastContactSource ?? "?"})` : "no contact logged");
  if (p.overdueDays !== null && p.overdueDays > 0) bits.push(`OVERDUE by ${p.overdueDays}d`);
  const b = formatBirthday(p);
  if (b) bits.push(`birthday ${b}${p.nextBirthday && p.nextBirthday.inDays <= 14 ? ` (in ${p.nextBirthday.inDays}d)` : ""}`);
  if (p.openPromises) bits.push(`${p.openPromises} open promise${p.openPromises > 1 ? "s" : ""}/follow-up${p.openPromises > 1 ? "s" : ""}`);
  if (p.emails.length) bits.push(p.emails.join(", "));
  if (p.archivedAt) bits.push("archived");
  return bits.join(" · ");
}

const cadence = z
  .union([z.string().max(40), z.number().int().min(1).max(730)])
  .nullable()
  .optional()
  .describe('How often to keep in touch: "weekly", "every 2 weeks", "monthly", or a number of days; null clears it');
const birthday = z.string().max(40).nullable().optional().describe('"March 4", "4 March 1990" or "1990-03-04"; null clears it');

export function peopleTools(ctx: Pick<ToolContext, "db" | "now" | "web" | "background">) {
  const { db, now, web } = ctx;
  const tz = async () => (await getProfile(db)).timezone;
  const summary = async (id: string) => {
    const t = await tz();
    const all = await peopleOverview(db, now(), t, { includeArchived: true });
    return fmtPerson(all.find((p) => p.id === id)!, now(), t);
  };
  return [
    defineTool({
      name: "list_people",
      description:
        "The user's people list (light CRM): relationship, keep-in-touch cadence, last contact, birthday, open promises, and who is overdue. Optional search by name.",
      inputSchema: z.object({
        query: z.string().max(80).optional().describe("Name or alias to filter by"),
        overdue_only: z.boolean().optional(),
        include_archived: z.boolean().optional(),
      }),
      run: (i) =>
        guard(async () => {
          const t = await tz();
          const q = i.query?.trim().toLowerCase();
          let rows = await peopleOverview(db, now(), t, { includeArchived: i.include_archived });
          if (q) rows = rows.filter((p) => [p.name, ...p.aliases].some((n) => n.toLowerCase().includes(q)));
          if (i.overdue_only) rows = rows.filter((p) => (p.overdueDays ?? 0) > 0);
          if (!rows.length) return q || i.overdue_only ? "No one matches." : "No people yet. Add someone with add_person.";
          return rows.map((p) => `• ${fmtPerson(p, now(), t)}`).join("\n");
        }),
    }),

    defineTool({
      name: "person",
      description: "Everything about one person: cadence, birthday, last contact, the user's note, open promises/follow-ups with them, and the user's notes that mention them.",
      inputSchema: z.object({ person: z.string().min(1).describe("Short id or name/alias") }),
      run: (i) =>
        guard(async () => {
          const t = await tz();
          const d = await personDossier(db, i.person);
          const lines = [await summary(d.person.id)];
          if (d.person.notes) lines.push(`Note: ${d.person.notes}`);
          lines.push(
            d.promises.length
              ? `Open:\n${d.promises.map((x) => `• ${shortId(x.id)} ${x.kind === "commitment" ? "promise" : "waiting on them"}: ${x.title}${x.dueAt ? ` (due ${localDate(x.dueAt, t)})` : ""}`).join("\n")}`
              : "No open promises or follow-ups.",
          );
          if (d.notes.length) lines.push(`Notes that mention them:\n${d.notes.map((n) => `• ${shortId(n.id)} ${localDate(n.createdAt, t)} ${n.title}`).join("\n")}`);
          return lines.join("\n");
        }),
    }),

    defineTool({
      name: "add_person",
      description:
        'Add someone to the people list ("keep in touch with Mom weekly", "Priya\'s birthday is March 4", a new colleague). Adding an existing name updates that person instead.',
      inputSchema: z.object({
        name: z.string().min(1).max(80),
        relationship: z.string().max(120).nullable().optional().describe('"sister", "manager at Acme"'),
        aliases: z.array(z.string().max(80)).max(10).optional().describe('Other names the user uses, e.g. ["Mom"]'),
        emails: z.array(z.string().max(200)).max(10).optional().describe("Used to recognise them in calendar invites"),
        cadence,
        birthday,
        notes: z.string().max(2000).nullable().optional(),
      }),
      run: (i) =>
        guard(async () => {
          const p = await createPerson(db, { name: i.name, relationship: i.relationship, aliases: i.aliases, emails: i.emails, cadence: i.cadence, birthday: i.birthday, notes: i.notes, source: "chat" }, now());
          return `Saved: ${await summary(p.id)}`;
        }),
    }),

    defineTool({
      name: "update_person",
      description: "Change someone's details: keep-in-touch cadence, birthday, relationship, note, name, aliases or emails. Pass only what changes; null clears.",
      inputSchema: z.object({
        person: z.string().min(1).describe("Short id or name/alias"),
        name: z.string().min(1).max(80).optional(),
        relationship: z.string().max(120).nullable().optional(),
        add_aliases: z.array(z.string().max(80)).max(10).optional(),
        remove_aliases: z.array(z.string().max(80)).max(10).optional(),
        add_emails: z.array(z.string().max(200)).max(10).optional(),
        remove_emails: z.array(z.string().max(200)).max(10).optional(),
        cadence,
        birthday,
        notes: z.string().max(2000).nullable().optional(),
      }),
      run: (i) =>
        guard(async () => {
          const d = await personDossier(db, i.person);
          const merge = (list: string[], add?: string[], remove?: string[]) =>
            add || remove ? [...list, ...(add ?? [])].filter((x) => !(remove ?? []).some((r) => r.toLowerCase() === x.toLowerCase())) : undefined;
          const p = await updatePerson(
            db,
            d.person.id,
            {
              name: i.name,
              relationship: i.relationship,
              notes: i.notes,
              cadence: i.cadence,
              birthday: i.birthday,
              aliases: merge(d.person.aliases, i.add_aliases, i.remove_aliases),
              emails: merge(d.person.emails, i.add_emails, i.remove_emails),
            },
            now(),
          );
          return `Updated: ${await summary(p.id)}`;
        }),
    }),

    defineTool({
      name: "log_contact",
      description: 'The user was in touch with someone ("I called Mom", "had coffee with Priya yesterday"): sets their last contact, which resets the keep-in-touch clock.',
      inputSchema: z.object({
        person: z.string().min(1).describe("Short id or name/alias"),
        when: z.string().optional().describe("User-local date or datetime (YYYY-MM-DD or YYYY-MM-DDTHH:mm); default now"),
      }),
      run: (i) =>
        guard(async () => {
          const at = i.when ? parseUserDateTime(i.when, await tz()) : now();
          if (at.getTime() > now().getTime() + 60_000) throw new Error("That's in the future; log contact after it happens.");
          const p = await touchPerson(db, i.person, at, "chat");
          return `Logged: ${await summary(p.id)}`;
        }),
    }),

    defineTool({
      name: "archive_person",
      description: "Archive someone (no more keep-in-touch nudges or birthday reminders; nothing is deleted), or restore them.",
      inputSchema: z.object({ person: z.string().min(1).describe("Short id or name/alias"), restore: z.boolean().optional() }),
      run: (i) =>
        guard(async () => {
          const p = await archivePerson(db, i.person, now(), i.restore ?? false);
          return `${i.restore ? "Restored" : "Archived"}: ${p.name}`;
        }),
    }),

    defineTool({
      name: "import_birthdays_from_memory",
      description:
        "Find birthdays in the user's confirmed memories about people that the people list doesn't have yet. Without confirm_ids it only lists proposals (nothing changes): show them and ask. After the user agrees, call again with the memory ids they confirmed and their own words as user_quote.",
      inputSchema: z.object({
        confirm_ids: z.array(z.string().min(4)).max(30).optional().describe("Memory ids from the proposals the user confirmed"),
        user_quote: z.string().optional().describe("Verbatim words from the user's own recent message agreeing (required with confirm_ids)"),
      }),
      run: (i) =>
        guard(async () => {
          if (!i.confirm_ids?.length) {
            const props = await birthdayProposals(db, now());
            if (!props.length) return "No new birthdays in your memories.";
            return `Proposals (nothing saved yet; ask the user):\n${props
              .map((p) => `• memory ${shortId(p.memoryId)}: ${p.name}${p.personId ? ` (${shortId(p.personId)})` : " (new person)"} → birthday ${p.birthday}. From: "${p.memory}"`)
              .join("\n")}`;
          }
          const userMsgs = (await ownerMessages(ctx)).map((m) => m.content);
          if (!i.user_quote || !quoteIsFromUser(i.user_quote, userMsgs)) {
            throw quoteRefusal(ctx, "user_quote", "user_quote must be a verbatim quote from the user's recent message confirming these birthdays. Ask the user first.");
          }
          const saved = await applyBirthdayProposals(db, i.confirm_ids, now());
          return `Saved birthdays: ${saved.map((p) => `${p.name} (${formatBirthday(p)})`).join(", ")}`;
        }),
    }),

    defineTool({
      name: "meeting_brief",
      description:
        "Prepare a brief for a meeting now: who's attending (matched to the people list, with last contact), open promises either way, the user's notes and recent conversation that mention them, and (if web search is connected and on) a few web highlights about their company. Defaults to the next meeting with other people.",
      inputSchema: z.object({ event: z.string().optional().describe("Calendar event short id (from calendar_events); default: the next meeting with other people") }),
      run: (i) =>
        guard(async () => {
          const event = i.event ? await resolveCalendarEvent(db, i.event) : (await upcomingMeetings(db, now(), 7, 1))[0];
          if (!event) return "No meetings with other people in the next 7 days (or the calendar hasn't synced invitees yet).";
          if (!event.attendees?.some((a) => !a.self)) return `Event ${calendarShortId(event.id)} has no other invitees on record, so there's nobody to brief on.`;
          return meetingBriefText({ db, web }, event, now());
        }),
    }),
  ];
}
