import { type Context, Bot, type BotConfig } from "grammy";
import {
  type DB,
  type Energy,
  addMinutesTo,
  buildDayContext,
  completeTask,
  createTask,
  endMode,
  formatLocalShort,
  freeOptions,
  getProfile,
  localDate,
  matters,
  minuteToHHmm,
  parseDuration,
  rankedOpenTasks,
  resolveId,
  respondToMatter,
  setMode,
  shortId,
  touchGoal,
  resolveGoalId,
  resolveTaskId,
} from "@steward/core";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";

export interface BotDeps {
  token: string;
  allowedChatId?: number;
  db: DB;
  /** Free-text handler (the LLM agent). Returns the reply text. */
  onText: (text: string, meta: { telegramMessageId: number }) => Promise<string>;
  /** Run a ritual now (manual /plan, /checkout). */
  ritual?: (kind: "morning" | "evening") => Promise<string>;
  /** One-time dashboard login link. */
  loginLink?: () => Promise<string>;
  log: Logger;
  now?: () => Date;
  /** For tests: skip getMe. */
  botInfo?: BotConfig<Context>["botInfo"];
  client?: BotConfig<Context>["client"];
}

const TELEGRAM_LIMIT = 4000;

/** Split long replies on line boundaries to stay under Telegram's 4096-char limit. */
export function chunkText(text: string, limit = TELEGRAM_LIMIT): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    if ((current + "\n" + line).length > limit && current) {
      chunks.push(current);
      current = "";
    }
    if (line.length > limit) {
      for (let i = 0; i < line.length; i += limit) chunks.push(line.slice(i, i + limit));
      continue;
    }
    current = current ? `${current}\n${line}` : line;
  }
  if (current) chunks.push(current);
  return chunks;
}

const HELP = `I'm Steward, your chief of staff. Just talk to me normally, e.g.
• "Remind me to send the invoice Thursday"
• "I told Priya I'd review her deck by Friday"
• "Idea: an AI tutor that teaches maths through stories"
• "What was that tutor idea from last month?"

Shortcuts:
/today: your day at a glance
/free 45 [low|medium|high]: options for free time
/plan: morning brief now · /checkout: evening check-out now
/focus 90m · /break 2h · /back
/pause: stop all proactive messages (/back resumes)
/tasks: top open tasks
/login: open the dashboard`;

const ENERGIES = ["low", "medium", "high"] as const;

export function createBot(deps: BotDeps): Bot {
  const now = deps.now ?? (() => new Date());
  const bot = new Bot(deps.token, { botInfo: deps.botInfo, client: deps.client });

  // Single-user lock: only the configured chat gets through (messages AND button presses).
  bot.use(async (ctx, next) => {
    const chatId = ctx.chat?.id;
    if (deps.allowedChatId === undefined) {
      if (ctx.message && chatId !== undefined) {
        await ctx.reply(
          `Steward isn't linked to a chat yet.\nYour chat id is ${chatId}.\nSet TELEGRAM_ALLOWED_CHAT_ID=${chatId} in .env and restart.`,
        );
      }
      return;
    }
    if (chatId !== deps.allowedChatId || (ctx.from && ctx.from.id !== deps.allowedChatId)) {
      deps.log.warn({ chatId, from: ctx.from?.id }, "ignored update from unknown chat/user");
      return;
    }
    await next();
  });

  const tz = async () => (await getProfile(deps.db)).timezone;
  const agentReply = async (ctx: Context, text: string) => {
    await ctx.replyWithChatAction("typing").catch(() => {});
    const reply = await deps.onText(text, { telegramMessageId: ctx.msg?.message_id ?? 0 });
    for (const chunk of chunkText(reply)) await ctx.reply(chunk);
  };

  bot.command(["start", "help"], (ctx) => ctx.reply(HELP));

  bot.command("tasks", async (ctx) => {
    const zone = await tz();
    const tasks = await rankedOpenTasks(deps.db, now(), zone, 10);
    if (tasks.length === 0) return ctx.reply("No open tasks. 🎉");
    return ctx.reply(
      tasks.map((t) => `• ${t.title}${t.dueAt ? ` (due ${formatLocalShort(t.dueAt, zone)})` : ""} [${shortId(t.id)}]`).join("\n"),
    );
  });

  bot.command("today", async (ctx) => {
    const d = await buildDayContext(deps.db, now());
    const lines = [`📅 ${formatLocalShort(d.now, d.tz).slice(0, 10)}${d.mode ? ` · ${d.mode.kind}` : ""}`];
    lines.push(
      d.events.length
        ? d.events.map((e) => `• ${e.allDay ? "all day" : formatLocalShort(e.start, d.tz).slice(-5)} ${e.summary ?? "(busy)"}`).join("\n")
        : "• calendar clear",
    );
    if (d.plan) lines.push("", "Plan:", ...d.plan.priorities.map((p, i) => `${i + 1}. ${p.title}`));
    lines.push("", `Done: ${d.completedToday.length}${d.completedToday.length ? ` (${d.completedToday.map((c) => c.title).join(", ")})` : ""}`);
    if (d.dueNow.length) lines.push(`Due: ${d.dueNow.map((t) => t.title).join("; ")}`);
    const next = d.gaps[0];
    if (next) lines.push(`Next free: ${minuteToHHmm(next.start)}-${minuteToHHmm(next.end)}`);
    return ctx.reply(lines.join("\n"));
  });

  bot.command("free", async (ctx) => {
    const [a, b] = (typeof ctx.match === "string" ? ctx.match : "").trim().split(/\s+/);
    const minutes = (a && parseDuration(a)) || 30;
    const energy: Energy = (ENERGIES as readonly string[]).includes(b ?? "") ? (b as Energy) : "medium";
    const opts = freeOptions(await buildDayContext(deps.db, now()), minutes, energy);
    const text = [`${minutes} free minutes, ${energy} energy. Options:`];
    const buttons = opts.map((o) => {
      if (o.kind === "task") {
        text.push(`• ${o.task.title} (${o.minutes}m): ${o.reason}`);
        return [{ text: `▶ ${o.task.title.slice(0, 28)}`, callback_data: `f:t:${shortId(o.task.id)}:${o.minutes}` }];
      }
      if (o.kind === "goal") {
        text.push(`• ${o.minutes}m on "${o.goal.title}": ${o.reason}`);
        return [{ text: `🎯 ${o.goal.title.slice(0, 28)}`, callback_data: `f:g:${shortId(o.goal.id)}:${o.minutes}` }];
      }
      text.push(`• Rest ${o.minutes}m: ${o.reason}`);
      return [{ text: `☕ Rest ${o.minutes}m`, callback_data: `f:r:-:${o.minutes}` }];
    });
    return ctx.reply(text.join("\n"), { reply_markup: { inline_keyboard: buttons } });
  });

  const modeCommand = (kind: "focus" | "break") => async (ctx: Context) => {
    const arg = typeof ctx.match === "string" ? ctx.match.trim() : "";
    const mins = arg ? parseDuration(arg) : kind === "focus" ? 60 : null;
    if (arg && !mins) return ctx.reply(`Couldn't read "${arg}". Try /${kind} 90m or /${kind} 2h.`);
    const at = now();
    const m = await setMode(deps.db, kind, { until: mins ? addMinutesTo(at, mins) : null }, at);
    const until = m.until ? ` until ${formatLocalShort(m.until, await tz())}` : "";
    return ctx.reply(kind === "focus" ? `Focus on${until}. I'll keep quiet. 🎯` : `Enjoy your break${until}. No nudges. ☕`);
  };
  bot.command("focus", modeCommand("focus"));
  bot.command("break", modeCommand("break"));
  bot.command("pause", async (ctx) => {
    await setMode(deps.db, "paused", {}, now());
    return ctx.reply("Paused: no proactive messages or rituals until you send /back.");
  });
  bot.command(["back", "resume"], async (ctx) => {
    const n = await endMode(deps.db, now());
    return ctx.reply(n ? "Welcome back. Want a suggestion for what's next? Try /free." : "You're already available.");
  });

  bot.command("plan", async (ctx) => {
    if (!deps.ritual) return ctx.reply("Rituals aren't running in this process.");
    await ctx.replyWithChatAction("typing").catch(() => {});
    const r = await deps.ritual("morning");
    if (r === "already sent") await ctx.reply("You already have today's brief. Tell me what changed and I'll replan.");
  });
  bot.command("checkout", async (ctx) => {
    if (!deps.ritual) return ctx.reply("Rituals aren't running in this process.");
    await ctx.replyWithChatAction("typing").catch(() => {});
    const r = await deps.ritual("evening");
    if (r === "already sent") await ctx.reply("Check-out already started today: just reply with how the day went.");
  });

  bot.command("login", async (ctx) => {
    if (!deps.loginLink) return ctx.reply("The dashboard isn't enabled.");
    return ctx.reply(`Your one-time dashboard link (valid 10 minutes):\n${await deps.loginLink()}`);
  });

  // ---------- Buttons ----------
  bot.on("callback_query:data", async (ctx) => {
    const [kind, ref, action, arg] = ctx.callbackQuery.data.split(":");
    const at = now();
    let toast = "Done";
    let follow: string | undefined;

    if (kind === "m" && ref && action) {
      const id = await resolveId(deps.db, matters, matters.id, ref);
      const [m] = await deps.db.select().from(matters).where(eq(matters.id, id));
      if (!m) return ctx.answerCallbackQuery({ text: "That item no longer exists." });
      switch (action) {
        case "done":
          if (m.taskId) await completeTask(deps.db, m.taskId, at);
          await respondToMatter(deps.db, id, "done", at);
          toast = "✅ Marked done";
          break;
        case "later":
          await respondToMatter(deps.db, id, { snoozeMinutes: 180 }, at);
          toast = "⏰ I'll bring it back in 3 hours";
          break;
        case "no":
          await respondToMatter(deps.db, id, "not_useful", at);
          await respondToMatter(deps.db, id, "dismiss", at);
          toast = "Got it, fewer of these";
          break;
        case "focus":
          await setMode(deps.db, "focus", { until: addMinutesTo(at, 60), note: m.summary.slice(0, 80) }, at);
          await respondToMatter(deps.db, id, "useful", at);
          await respondToMatter(deps.db, id, "done", at);
          toast = "🎯 Focus for 60 minutes";
          break;
        case "wasbreak":
          // Declared after the fact: the last 75 minutes become an intentional break (never counted as drift).
          await setMode(deps.db, "break", { until: addMinutesTo(at, 30), note: "declared after the fact" }, addMinutesTo(at, -75));
          await respondToMatter(deps.db, id, "done", at);
          toast = "☕ Logged as a break. Enjoy it.";
          break;
        case "focus45":
          await setMode(deps.db, "focus", { until: addMinutesTo(at, 45), note: "back on track" }, at);
          await respondToMatter(deps.db, id, "useful", at);
          await respondToMatter(deps.db, id, "done", at);
          toast = "🎯 45 minutes of focus. You've got this.";
          break;
        case "break":
          await setMode(deps.db, "break", { until: addMinutesTo(at, 30) }, at);
          await respondToMatter(deps.db, id, "done", at);
          toast = "☕ Enjoy the break";
          break;
        case "ok":
          await respondToMatter(deps.db, id, "done", at);
          toast = "👍";
          break;
        case "replan":
          await respondToMatter(deps.db, id, "useful", at);
          await respondToMatter(deps.db, id, "done", at);
          toast = "Making a rescue plan…";
          follow = "My day slipped. Make me a realistic rescue plan for the rest of today and save it.";
          break;
        case "plan": {
          const goalRef = m.key.split(":")[1];
          if (goalRef) {
            const goalId = await resolveGoalId(deps.db, goalRef);
            const tomorrow = localDate(addMinutesTo(at, 24 * 60), await tz());
            await createTask(deps.db, { title: `30 minutes on: ${m.summary.match(/"(.+)"/)?.[1] ?? "goal"}`, goalId, estMin: 30, scheduledFor: tomorrow, status: "scheduled" }, at);
          }
          await respondToMatter(deps.db, id, "useful", at);
          await respondToMatter(deps.db, id, "done", at);
          toast = "📅 Added 30 minutes for tomorrow";
          break;
        }
      }
    } else if (kind === "r" && ref === "morning") {
      toast = action === "ok" ? "👍 Plan locked in" : "Tell me what to change";
      if (action === "edit") follow = undefined;
      if (action === "edit") await ctx.reply("What should change? e.g. \"swap the proposal for errands\" or \"I only have the afternoon\".");
    } else if (kind === "f" && ref && action) {
      const minutes = Number(arg) || 30;
      const until = addMinutesTo(at, minutes);
      if (ref === "t") {
        const taskId = await resolveTaskId(deps.db, action);
        const t = (await rankedOpenTasks(deps.db, at, await tz(), 50)).find((x) => x.id === taskId);
        await setMode(deps.db, "focus", { until, note: t?.title.slice(0, 80) }, at);
        toast = `🎯 Focus ${minutes}m${t ? `: ${t.title.slice(0, 40)}` : ""}`;
      } else if (ref === "g") {
        const goalId = await resolveGoalId(deps.db, action);
        await touchGoal(deps.db, goalId, at);
        await setMode(deps.db, "focus", { until, note: "goal time" }, at);
        toast = `🎯 ${minutes} minutes on your goal`;
      } else {
        await setMode(deps.db, "break", { until }, at);
        toast = `☕ Rest ${minutes}m, guilt-free`;
      }
    }

    await ctx.answerCallbackQuery({ text: toast });
    // One press per message: remove the keyboard so a button can't run twice.
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    if (follow) await agentReply(ctx, follow);
  });

  bot.on("message:text", async (ctx) => {
    const typing = setInterval(() => ctx.replyWithChatAction("typing").catch(() => {}), 4500);
    try {
      await agentReply(ctx, ctx.message.text);
    } finally {
      clearInterval(typing);
    }
  });

  bot.catch(async (err) => {
    deps.log.error({ err: err.error }, "bot handler failed");
    await err.ctx.reply("Sorry, something went wrong on my side. Try again in a moment.").catch(() => {});
  });

  return bot;
}
