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
  learningItems,
  learningOverview,
  listLearningItems,
  listTracks,
  resolveItemId,
  updateLearningItem,
  listInsights,
  respondInsight,
  saveWeeklyPlan,
  updateProfile,
  weeklyPlanFor,
  touchGoal,
  resolveGoalId,
  resolveTaskId,
} from "@steward/core";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import { type Captured, URL_RE } from "./capture.ts";

export interface BotDeps {
  token: string;
  allowedChatId?: number;
  db: DB;
  /** Free-text handler (the LLM agent). Returns the reply text. */
  onText: (text: string, meta: { telegramMessageId: number }) => Promise<string>;
  /** Run a ritual now (manual /plan, /checkout, /review, /digest). */
  ritual?: (kind: "morning" | "evening" | "weekly" | "digest") => Promise<string>;
  /** One-time dashboard login link. */
  loginLink?: () => Promise<string>;
  /** Save a link to learn from (no LLM chat call). */
  capture?: (url: string, note: string | null) => Promise<Captured>;
  log: Logger;
  now?: () => Date;
  /** Approve/decline a gated action (e.g. adding focus blocks to the calendar). */
  decideApproval?: (id: string, decision: "approve" | "decline") => Promise<{ status: string; result: string | null }>;
  /** Called after every handled update (live dashboard refresh). */
  onChange?: () => void;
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
/plan: morning brief now · /checkout: evening check-out now · /review: weekly review now
/focus 90m · /break 2h · /back
/pause: stop all proactive messages (/back resumes)
/tasks: top open tasks
/learn: your learning tracks and queue · /digest: this week's picks
Share any link to save it for learning.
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
    deps.onChange?.();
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

  bot.command("review", async (ctx) => {
    if (!deps.ritual) return ctx.reply("Rituals aren't running in this process.");
    await ctx.replyWithChatAction("typing").catch(() => {});
    const r = await deps.ritual("weekly");
    if (r === "already sent") await ctx.reply("This week's review is already out. Reply to it, or ask me for any week's numbers.");
  });

  bot.command("digest", async (ctx) => {
    if (!deps.ritual) return ctx.reply("Rituals aren't running in this process.");
    await ctx.replyWithChatAction("typing").catch(() => {});
    const r = await deps.ritual("digest");
    if (!r.startsWith("sent")) await ctx.reply(`Digest: ${r}.`);
  });

  bot.command("login", async (ctx) => {
    if (!deps.loginLink) return ctx.reply("The dashboard isn't enabled.");
    return ctx.reply(`Your one-time dashboard link (valid 10 minutes):\n${await deps.loginLink()}`);
  });

  bot.command("learn", async (ctx) => {
    const o = await learningOverview(deps.db, now());
    if (!o.tracks.length) return ctx.reply("No learning tracks yet. Tell me what you want to learn and I'll propose a roadmap.");
    const queue = await listLearningItems(deps.db, { limit: 30 });
    const lines: string[] = [];
    for (const t of o.tracks) {
      const done = t.roadmap.filter((m) => m.done).length;
      const next = queue.find((q) => q.trackId === t.id);
      lines.push(`📚 ${t.title}: ${done}/${t.roadmap.length} milestones · ${t.queued} queued`);
      if (next) lines.push(`   next: ${next.title}${next.estMin ? ` (${next.estMin}m)` : ""}`);
    }
    if (o.untriaged) lines.push(`\n📥 ${o.untriaged} saved links without a track (sort them on the dashboard or ask me)`);
    if (o.suggested) lines.push(`💡 ${o.suggested} suggestions waiting for your OK`);
    lines.push(`\nFinished this week: ${o.finishedThisWeek}`);
    const first = queue[0];
    return ctx.reply(lines.join("\n"), first ? { reply_markup: { inline_keyboard: [[{ text: `▶ Start: ${first.title.slice(0, 30)}`, callback_data: `l:${shortId(first.id)}:start` }]] } } : {});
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
          await setMode(deps.db, "focus", { until: addMinutesTo(at, 60), note: m.summary.slice(0, 80), taskId: m.taskId }, at);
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
    } else if (kind === "l" && ref && action) {
      const itemId = await resolveItemId(deps.db, ref);
      const [item] = await deps.db.select().from(learningItems).where(eq(learningItems.id, itemId));
      if (!item) return ctx.answerCallbackQuery({ text: "That item no longer exists." });
      if (action === "start") {
        await updateLearningItem(deps.db, itemId, { status: "in_progress" }, at);
        await setMode(deps.db, "focus", { until: addMinutesTo(at, Math.min(item.estMin ?? 30, 120)), note: `learning: ${item.title.slice(0, 60)}`, learningItemId: itemId }, at);
        toast = "▶ Enjoy. Focus mode is on.";
        await ctx.reply(`${item.title}${item.url ? `\n${item.url}` : ""}`, {
          reply_markup: { inline_keyboard: [[{ text: "✅ Finished", callback_data: `l:${ref}:done` }, { text: "⏸ Later", callback_data: `l:${ref}:pause` }]] },
        });
      } else if (action === "done") {
        await updateLearningItem(deps.db, itemId, { status: "done" }, at);
        await endMode(deps.db, at);
        toast = "✅ Nice!";
        await ctx.reply(`Done: ${item.title}. What's one thing you'll remember from it? (just reply)`);
      } else if (action === "pause") {
        await updateLearningItem(deps.db, itemId, { status: "queued" }, at).catch(() => {});
        await endMode(deps.db, at);
        toast = "⏸ Back in the queue";
      } else if (action === "drop") {
        await updateLearningItem(deps.db, itemId, { status: "dropped" }, at);
        toast = "🗑 Dropped";
      } else if (action === "ok") {
        await updateLearningItem(deps.db, itemId, { status: item.trackId ? "queued" : "backlog" }, at).catch(async () => {
          await updateLearningItem(deps.db, itemId, { status: "backlog" }, at);
        });
        toast = "👍 Added";
      } else if (action === "t" && arg) {
        await updateLearningItem(deps.db, itemId, { trackId: arg }, at);
        await updateLearningItem(deps.db, itemId, { status: "queued" }, at).catch(() => {});
        toast = "📚 Filed";
      }
    } else if (kind === "a" && ref && action) {
      if (!deps.decideApproval) return ctx.answerCallbackQuery({ text: "Approvals aren't available here." });
      try {
        const r = await deps.decideApproval(ref, action === "yes" ? "approve" : "decline");
        toast = r.status === "executed" ? "✅ Done" : r.status === "declined" ? "❌ Declined" : `⚠️ ${r.status}`;
        if (r.status === "executed" || r.status === "failed") follow = undefined;
        if (r.result) await ctx.reply(r.status === "failed" ? `Couldn't do it: ${r.result}` : r.result);
      } catch (err) {
        toast = (err as Error).message.slice(0, 180);
      }
    } else if (kind === "w" && ref && action) {
      const plan = await weeklyPlanFor(deps.db, ref);
      if (action === "accept" && plan) {
        await saveWeeklyPlan(deps.db, ref, { priorities: plan.priorities, accepted: true, reviewId: plan.reviewId });
        toast = "✅ Locked in for next week";
      } else {
        toast = "Tell me what to change";
        await ctx.reply("What should next week's priorities be? Edit freely, e.g. \"swap #2 for the tax filing\".");
      }
    } else if (kind === "i" && ref && action) {
      const match = (await listInsights(deps.db, ["proposed"])).find((x) => x.id.startsWith(ref));
      if (match) await respondInsight(deps.db, match.id, action === "yes" ? "confirm" : "reject", at);
      toast = action === "yes" ? "👍 Noted. I'll keep that in mind" : "👎 Dropped";
    } else if (kind === "u" && ref && action) {
      const p = await getProfile(deps.db);
      const set = new Set(p.settings.mutedNudgeTypes);
      if (action === "mute") set.add(ref);
      await updateProfile(deps.db, { settings: { mutedNudgeTypes: [...set] } });
      toast = action === "mute" ? "🔕 Muted (urgent items still get through)" : "Keeping them";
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
        await setMode(deps.db, "focus", { until, note: t?.title.slice(0, 80), taskId, goalId: t?.goalId ?? null }, at);
        toast = `🎯 Focus ${minutes}m${t ? `: ${t.title.slice(0, 40)}` : ""}`;
      } else if (ref === "g") {
        const goalId = await resolveGoalId(deps.db, action);
        await touchGoal(deps.db, goalId, at);
        await setMode(deps.db, "focus", { until, note: "goal time", goalId }, at);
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

  bot.on("message:text", async (ctx, next) => {
    // Links → learning queue (share sheet). Fast path: no chat model call.
    const urls = [...new Set(ctx.message.text.match(URL_RE) ?? [])].slice(0, 3);
    if (!urls.length || !deps.capture) return next();
    const rest = ctx.message.text.replace(URL_RE, " ").replace(/\s+/g, " ").trim();
    await ctx.replyWithChatAction("typing").catch(() => {});
    const tracks = await listTracks(deps.db, ["active"]);
    for (const url of urls) {
      try {
        const c = await deps.capture(url, rest.length > 3 ? rest.slice(0, 500) : null);
        const it = c.item;
        const len = it.estMin ? ` · ${it.estMin} min` : "";
        const where = c.duplicate
          ? `already saved (${it.status})`
          : it.status === "queued"
            ? `queued in ${c.trackTitle ?? "your track"}`
            : it.trackId
              ? `in the backlog (${c.trackTitle}'s queue is full)`
              : "saved to your backlog";
        const id = shortId(it.id);
        const buttons = c.duplicate
          ? []
          : [
              [{ text: "▶ Start now", callback_data: `l:${id}:start` }, { text: "🗑 Not for me", callback_data: `l:${id}:drop` }],
              ...(!it.trackId && tracks.length ? [tracks.slice(0, 3).map((t) => ({ text: `→ ${t.title.slice(0, 20)}`, callback_data: `l:${id}:t:${shortId(t.id)}` }))] : []),
            ];
        await ctx.reply(`📚 ${it.title}\n${it.type}${len} · ${where}${c.blocked ? "\n(couldn't fetch details: link blocked for safety)" : ""}`, {
          reply_markup: buttons.length ? { inline_keyboard: buttons } : undefined,
        });
      } catch (err) {
        deps.log.warn({ err: String(err) }, "capture failed");
        await ctx.reply(`Couldn't save ${url}: ${(err as Error).message}`);
      }
    }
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
