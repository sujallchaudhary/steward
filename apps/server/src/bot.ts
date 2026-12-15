import { type Context, Bot, type BotConfig } from "grammy";
import {
  type DB,
  addMinutesTo,
  endMode,
  formatLocalShort,
  getProfile,
  parseDuration,
  rankedOpenTasks,
  setMode,
  shortId,
} from "@steward/core";
import type { Logger } from "pino";

export interface BotDeps {
  token: string;
  allowedChatId?: number;
  db: DB;
  /** Free-text handler (the LLM agent). Returns the reply text. */
  onText: (text: string, meta: { telegramMessageId: number }) => Promise<string>;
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
• "What should I do next?"

Shortcuts:
/tasks: top open tasks
/focus 90m: start focus time
/break 2h: intentional break (I'll stay quiet)
/back: end focus/break
/help: this message`;

export function createBot(deps: BotDeps): Bot {
  const now = deps.now ?? (() => new Date());
  const bot = new Bot(deps.token, { botInfo: deps.botInfo, client: deps.client });

  // Single-user lock: only the configured chat gets through.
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
    if (chatId !== deps.allowedChatId) {
      deps.log.warn({ chatId }, "ignored update from unknown chat");
      return;
    }
    await next();
  });

  bot.command(["start", "help"], (ctx) => ctx.reply(HELP));

  bot.command("tasks", async (ctx) => {
    const tz = (await getProfile(deps.db)).timezone;
    const tasks = await rankedOpenTasks(deps.db, now(), tz, 10);
    if (tasks.length === 0) return ctx.reply("No open tasks. 🎉");
    const lines = tasks.map((t) => {
      const due = t.dueAt ? ` (due ${formatLocalShort(t.dueAt, tz)})` : "";
      return `• ${t.title}${due} [${shortId(t.id)}]`;
    });
    return ctx.reply(lines.join("\n"));
  });

  const modeCommand = (kind: "focus" | "break") => async (ctx: Context) => {
    const arg = typeof ctx.match === "string" ? ctx.match.trim() : "";
    const mins = arg ? parseDuration(arg) : kind === "focus" ? 60 : null;
    if (arg && !mins) return ctx.reply(`Couldn't read "${arg}". Try /${kind} 90m or /${kind} 2h.`);
    const at = now();
    const tz = (await getProfile(deps.db)).timezone;
    const m = await setMode(deps.db, kind, { until: mins ? addMinutesTo(at, mins) : null }, at);
    const until = m.until ? ` until ${formatLocalShort(m.until, tz)}` : "";
    return ctx.reply(kind === "focus" ? `Focus on${until}. I'll keep quiet. 🎯` : `Enjoy your break${until}. No nudges. ☕`);
  };
  bot.command("focus", modeCommand("focus"));
  bot.command("break", modeCommand("break"));
  bot.command("back", async (ctx) => {
    const n = await endMode(deps.db, now());
    return ctx.reply(n ? "Welcome back. Want a suggestion for what's next?" : "You're already available.");
  });

  bot.on("message:text", async (ctx) => {
    await ctx.replyWithChatAction("typing").catch(() => {});
    const typing = setInterval(() => ctx.replyWithChatAction("typing").catch(() => {}), 4500);
    try {
      const reply = await deps.onText(ctx.message.text, { telegramMessageId: ctx.message.message_id });
      for (const chunk of chunkText(reply)) await ctx.reply(chunk);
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
