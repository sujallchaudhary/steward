/**
 * Reminder tools: "remind me at 5pm" fires at 5pm, every time. Unlike tasks and nudges, reminders
 * skip the interruption budget, the decider and quiet hours (the user picked the minute). Delivery
 * is the reminders job in apps/server/src/jobs.ts; these tools only create, list and cancel.
 * Classified in tools.ts: list_reminders is read-only; set/cancel stay off MCP (they schedule or
 * stop messages to the user's phone).
 */
import {
  type DB,
  type Reminder,
  cancelReminder,
  createReminder,
  formatLocalShort,
  getProfile,
  listReminders,
  shortId,
} from "@steward/core";
import { z } from "zod";
import { type ToolContext, defineTool, guard } from "./tools.ts";

export function fmtReminder(r: Reminder, tz: string): string {
  const bits = [`${shortId(r.id)} · ${formatLocalShort(r.fireAt, tz)} · ${r.text}`];
  if (r.kind === "prompt") bits.push("Steward answers it then");
  if (r.recurrence) bits.push(`repeats ${r.recurrence}`);
  if (r.taskId) bits.push(`task ${shortId(r.taskId)}`);
  if (r.status !== "pending") bits.push(r.status === "sent" && !r.deliveredAt ? "sent? (outcome unknown)" : r.status);
  if (r.lastError && r.status !== "pending") bits.push(r.lastError);
  return bits.join(" · ");
}

export function reminderTools({ db, now }: Pick<ToolContext, "db" | "now">) {
  const tz = async (d: DB) => (await getProfile(d)).timezone;
  return [
    defineTool({
      name: "set_reminder",
      description:
        'Set a reminder that fires at an exact time ("remind me at 5pm to call Mum", "in 20 minutes", "every weekday at 9"). It is always sent on time, even in quiet hours. kind=prompt stores an instruction Steward answers at that time from the user\'s data ("tell me what\'s due today"); it stays silent if there\'s nothing to report.',
      inputSchema: z.object({
        text: z.string().min(1).max(500).describe("What to remind them of, in their words (for kind=prompt: the instruction)"),
        when: z
          .string()
          .optional()
          .describe("User-local time: YYYY-MM-DDTHH:mm, or HH:mm for the next time that clock time comes round. Use this or in_minutes."),
        in_minutes: z.number().int().min(1).max(525_600).optional().describe("Minutes from now (for 'in 20 minutes')"),
        recurrence: z.string().optional().describe('Repeat rule: "daily" | "weekdays" | "weekly:MO,TH" | "monthly:15" | "monthly:last" (optional /N = every N)'),
        task_id: z.string().optional().describe("Short id of a related task (Done on the reminder completes it)"),
        kind: z.enum(["message", "prompt"]).optional(),
      }),
      run: (i) =>
        guard(async () => {
          if ((i.when === undefined) === (i.in_minutes === undefined)) throw new Error("Give exactly one of when or in_minutes.");
          const r = await createReminder(
            db,
            { text: i.text, when: i.when, inMinutes: i.in_minutes, recurrence: i.recurrence, taskId: i.task_id, kind: i.kind },
            now(),
          );
          return `Reminder set: ${fmtReminder(r, await tz(db))}`;
        }),
    }),

    defineTool({
      name: "list_reminders",
      description: "Upcoming reminders (with ids), or recent ones that fired, were missed or cancelled.",
      inputSchema: z.object({ include_recent: z.boolean().optional().describe("Also show the last week's fired/missed/cancelled ones") }),
      run: (i) =>
        guard(async () => {
          const zone = await tz(db);
          const upcoming = await listReminders(db, { statuses: ["pending"], limit: 50 });
          const lines = [upcoming.length ? `Upcoming:\n${upcoming.map((r) => `• ${fmtReminder(r, zone)}`).join("\n")}` : "No upcoming reminders."];
          if (i.include_recent) {
            const recent = await listReminders(db, { statuses: ["sent", "done", "missed", "cancelled"], since: new Date(now().getTime() - 7 * 86_400_000), limit: 20 });
            if (recent.length) lines.push(`Recent:\n${recent.map((r) => `• ${fmtReminder(r, zone)}`).join("\n")}`);
          }
          return lines.join("\n\n");
        }),
    }),

    defineTool({
      name: "cancel_reminder",
      description: "Cancel a pending reminder by id (from list_reminders). For a repeating reminder this stops the whole series.",
      inputSchema: z.object({ id: z.string() }),
      run: (i) =>
        guard(async () => {
          const { reminder, cancelled } = await cancelReminder(db, i.id);
          return `Cancelled: ${fmtReminder(reminder, await tz(db))}${reminder.recurrence ? " (no more repeats)" : ""}${cancelled > 1 ? ` · ${cancelled} pending occurrences` : ""}`;
        }),
    }),
  ];
}
