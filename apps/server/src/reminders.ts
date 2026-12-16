/**
 * Reminder delivery (the `reminders-fire` job, every minute) and its buttons. No model call for
 * plain reminders, and no interruption budget, decider, quiet hours or mode check: the user asked
 * for this minute. Sends still go through the recording notifier (saved to the conversation).
 */
import type { Button, Notifier, ReminderPromptResult } from "@steward/brain";
import {
  type DB,
  type Reminder,
  addMinutesTo,
  claimDue,
  completeReminder,
  completeTask,
  expireOverdue,
  flagUnknownOutcomes,
  getProfile,
  getReminder,
  isLate,
  markDelivered,
  markFailed,
  markSkipped,
  runInProgress,
  shortId,
  snoozeReminder,
  tomorrowSameTime,
} from "@steward/core";
import { TZDate } from "@date-fns/tz";
import type { Logger } from "pino";

export interface ReminderJobDeps {
  db: DB;
  notifier: Notifier;
  log: Pick<Logger, "info" | "warn">;
  /** Answer a `prompt` reminder (brain `runReminderPrompt`). Absent = send the instruction as a plain reminder. */
  prompt?: (r: Reminder, now: Date) => Promise<ReminderPromptResult>;
  onChange?: () => void;
}

export interface ReminderRunReport {
  sent: number;
  silent: number;
  failed: number;
  missed: number;
  unknown: number;
}

export function reminderButtons(id: string): Button[][] {
  const ref = shortId(id);
  return [
    [
      { text: "✅ Done", data: `rm:${ref}:done` },
      { text: "+10 min", data: `rm:${ref}:10` },
      { text: "+1 h", data: `rm:${ref}:60` },
      { text: "Tomorrow", data: `rm:${ref}:tom` },
    ],
  ];
}

const hhmm = (d: Date, tz: string) => {
  const l = new TZDate(d, tz);
  return `${String(l.getHours()).padStart(2, "0")}:${String(l.getMinutes()).padStart(2, "0")}`;
};

/** The message for a reminder: "⏰ Call Mum", with "(late, was due 17:00)" after downtime. */
export function reminderText(r: Pick<Reminder, "text" | "fireAt">, body: string, now: Date, tz: string): string {
  return `⏰ ${body}${isLate(r, now) ? ` (late, was due ${hhmm(r.fireAt, tz)})` : ""}`;
}

/** Telegram answered with an API error (nothing was delivered): safe to try again. Network errors aren't. */
const definitelyNotDelivered = (err: unknown) => typeof (err as { error_code?: unknown })?.error_code === "number";

/** One pass: expire stale reminders, flag unknown outcomes, claim and send what's due. */
export async function runReminders(deps: ReminderJobDeps, now = new Date()): Promise<ReminderRunReport> {
  const { db, log } = deps;
  const report: ReminderRunReport = { sent: 0, silent: 0, failed: 0, missed: 0, unknown: 0 };
  const tz = (await getProfile(db)).timezone;

  for (const r of await expireOverdue(db, now)) {
    report.missed++;
    log.warn({ reminder: shortId(r.id), fireAt: r.fireAt }, "reminder missed (more than 2 h late); the morning brief will mention it");
  }
  for (const r of await flagUnknownOutcomes(db, now)) {
    report.unknown++;
    log.warn({ reminder: shortId(r.id), claimedAt: r.claimedAt }, "reminder outcome unknown (claimed, never confirmed sent); not re-sending");
  }

  const claimed = await claimDue(db, now);
  // Plain reminders first: a slow prompt run must not hold them up.
  const ordered = [...claimed.filter((r) => r.kind === "message"), ...claimed.filter((r) => r.kind !== "message")];
  for (const r of ordered) {
    let body = r.text;
    if (r.kind === "prompt") {
      if (await runInProgress(db, r)) {
        await markSkipped(db, r.id, "skipped: the previous run of this reminder was still in progress");
        log.warn({ reminder: shortId(r.id) }, "prompt reminder skipped: previous run still in progress");
        continue;
      }
      const out: ReminderPromptResult = deps.prompt
        ? await deps.prompt(r, now).catch((err: unknown) => ({ skipped: err instanceof Error ? err.message : String(err) }))
        : { skipped: "answering isn't available" };
      if ("skipped" in out) {
        log.warn({ reminder: shortId(r.id), reason: out.skipped }, "prompt reminder sent as plain text");
        body = `${r.text}\n(I couldn't prepare an answer: ${out.skipped.slice(0, 120)})`;
      } else if (!out.report) {
        await markDelivered(db, r.id, now, { silent: true, note: "nothing to report" });
        report.silent++;
        continue;
      } else {
        body = out.text;
      }
    }
    try {
      await deps.notifier.send(reminderText(r, body, now, tz), reminderButtons(r.id));
      await markDelivered(db, r.id, now);
      report.sent++;
    } catch (err) {
      const status = await markFailed(db, r.id, err instanceof Error ? err.message : String(err), now, { retry: definitelyNotDelivered(err) });
      report.failed++;
      log.warn({ reminder: shortId(r.id), err: String(err), status }, "reminder send failed");
    }
  }
  if (claimed.length || report.missed || report.unknown) deps.onChange?.();
  return report;
}

/** Done / +10 min / +1 h / Tomorrow on a sent reminder. */
export async function reminderButton(db: DB, ref: string, action: string, at: Date, tz: string): Promise<string> {
  let r: Reminder;
  try {
    r = await getReminder(db, ref);
  } catch {
    return "That reminder no longer exists.";
  }
  try {
    if (action === "done") {
      await completeReminder(db, r.id, at);
      if (r.taskId) await completeTask(db, r.taskId, at).catch(() => {});
      return r.taskId ? "✅ Done (task completed too)" : "✅ Done";
    }
    if (action !== "tom" && action !== "10" && action !== "60") return "Unknown option";
    const until = action === "tom" ? tomorrowSameTime(r.fireAt, at, tz) : addMinutesTo(at, Number(action));
    const next = await snoozeReminder(db, r.id, until, at);
    return action === "tom" ? `⏰ Tomorrow at ${hhmm(next.fireAt, tz)}` : `⏰ I'll remind you again at ${hhmm(next.fireAt, tz)}`;
  } catch (err) {
    return (err as Error).message.slice(0, 180);
  }
}
