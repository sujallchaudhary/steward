/**
 * Reminder helpers that need the model or the brain's text: answering a `prompt` reminder at fire
 * time ("every weekday at 9, tell me what's due"), and the morning brief's line about reminders
 * missed while Steward was offline. Delivery itself is code (apps/server/src/reminders.ts).
 */
import { buildDayContext, formatLocal, formatLocalShort, localToDate, missedRemindersSince, renderDay, spendSince } from "@steward/core";
import { z } from "zod";
import { memoryBlock } from "./context.ts";
import { type LlmDeps, structured } from "./llm.ts";
import { ROUTES, worstCaseUsd } from "./models.ts";
import { PROACTIVE_ROUTES } from "./observer.ts";

export type ReminderPromptResult = { report: true; text: string } | { report: false } | { skipped: string };

const PromptSchema = z.object({
  nothing_to_report: z.boolean(),
  message: z.string(),
});

/**
 * Answer a scheduled instruction from the user's own data, inside the background allowance. One
 * structured call, no tools: it can read today's state but can't change anything.
 */
export async function runReminderPrompt(
  deps: LlmDeps & { proactiveBudgetUsd?: number },
  instruction: string,
  now: Date,
): Promise<ReminderPromptResult> {
  const ctx = await buildDayContext(deps.db, now);
  const dayStart = localToDate(ctx.day, "00:00", ctx.tz);
  if ((await spendSince(deps.db, dayStart, PROACTIVE_ROUTES)) + worstCaseUsd(ROUTES.observe, 6_000) > (deps.proactiveBudgetUsd ?? 0.5)) {
    return { skipped: "today's background allowance is spent" };
  }
  const out = await structured(deps, {
    route: ROUTES.observe,
    routeName: "reminder_prompt",
    system: `You are Steward, the user's chief of staff. The user scheduled the instruction below to run now. Carry it out using only the data given.
- You have no web access or tools: if it asks for something not in the data (weather, news, prices), say in one line that you can't see that, and give whatever the data does cover.
- nothing_to_report=true only when the instruction is conditional ("tell me if…", "only if…") and nothing qualifies; then message can be empty. Otherwise answer it.
- Plain text for Telegram, "•" bullets, under 120 words, absolute dates. Never invent tasks, events or facts not in the data.`,
    user: `${await memoryBlock(deps.db, ctx.profile, now)}

Now: ${formatLocal(now, ctx.tz)} (${ctx.tz})
Instruction: ${instruction}

${renderDay(ctx)}`,
    schema: PromptSchema,
  });
  const text = out.message.trim();
  return out.nothing_to_report || !text ? { report: false } : { report: true, text };
}

/** For the morning brief: reminders marked missed in the last day (Steward was down, or the send failed). */
export async function missedRemindersNote(deps: Pick<LlmDeps, "db">, now: Date, tz: string): Promise<string> {
  const missed = await missedRemindersSince(deps.db, new Date(now.getTime() - 86_400_000));
  if (!missed.length) return "";
  return `\n\nReminders that didn't reach you on time:\n${missed.map((r) => `• ${formatLocalShort(r.fireAt, tz)}: ${r.text}`).join("\n")}`;
}
