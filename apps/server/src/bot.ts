import { type ChatImage, ImageError, MAX_CHAT_IMAGES, MAX_IMAGE_BYTES, toChatImage } from "@steward/brain";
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
  startChatSession,
} from "@steward/core";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import { type Captured, URL_RE } from "./capture.ts";
import { helpText, newChatReply } from "./help.ts";
import { type ButtonDeps, handleButton, startQuiz } from "./buttons.ts";
import { VoiceError, heardLine, voiceText } from "./integrations/voice.ts";
import { keyboard } from "./notifier.ts";

export interface BotDeps {
  token: string;
  /** Read on every update (may be a getter, so linking takes effect immediately). */
  allowedChatId?: number;
  /** Link this chat using a one-time code from the dashboard. Returns false for a bad/expired code. */
  linkChat?: (code: string, chatId: number) => Promise<boolean>;
  db: DB;
  /** Free-text handler (the LLM agent). Returns the reply text. `images`: photos for this turn (caption = text). */
  onText: (text: string, meta: { telegramMessageId: number; images?: ChatImage[] }) => Promise<string>;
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
  /** Cheap model for learning session goals (button presses). Absent = deterministic plan. */
  llm?: ButtonDeps["llm"];
  /** Called after every handled update (live dashboard refresh). */
  onChange?: () => void;
  /** Voice notes: audio → transcript (throws VoiceError with a user-facing message). Absent = off. */
  transcribe?: (audio: Uint8Array, seconds: number) => Promise<string>;
  /** For tests: fetch a Telegram file. */
  download?: (url: string) => Promise<Uint8Array>;
  /** Photos sent as an album arrive one message each: wait this long for the rest (ms, default 1500). */
  albumWaitMs?: number;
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



const ENERGIES = ["low", "medium", "high"] as const;

/** Telegram shows a chat action for ~5s: re-send it every 4s until the work is done. */
export const TYPING_INTERVAL_MS = 4_000;
export async function whileTyping<T>(ping: () => Promise<unknown>, work: () => Promise<T>, everyMs = TYPING_INTERVAL_MS): Promise<T> {
  void ping().catch(() => {});
  const timer = setInterval(() => void ping().catch(() => {}), everyMs);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

export function createBot(deps: BotDeps): Bot {
  const now = deps.now ?? (() => new Date());
  const bot = new Bot(deps.token, { botInfo: deps.botInfo, client: deps.client });

  // Single-user lock: only the configured chat gets through (messages AND button presses).
  bot.use(async (ctx, next) => {
    const chatId = ctx.chat?.id;
    // Linking: "/start link-CODE" (the dashboard's t.me deep link) or "/link CODE". The code proves
    // dashboard access, so it may (re)link even when another chat is linked. Private chats only.
    const link = /^\/(?:start\s+link-|link\s+)([A-Za-z0-9]{6,32})$/.exec(ctx.message?.text?.trim() ?? "");
    if (link && deps.linkChat && ctx.chat?.type === "private" && ctx.from?.id === chatId && chatId !== undefined) {
      const ok = await deps.linkChat(link[1]!, chatId);
      deps.log.info({ chatId, ok }, "telegram link attempt");
      await ctx.reply(
        ok
          ? "Linked ✅ I'll talk to you here from now on. Say hi, or send /help."
          : "That link code is invalid or has expired. Make a new one in the dashboard: Connectors → Telegram → Link.",
      );
      if (ok) deps.onChange?.();
      return;
    }
    if (deps.allowedChatId === undefined) {
      if (ctx.message && chatId !== undefined) {
        await ctx.reply("Steward isn't linked to a chat yet. Open the dashboard → Connectors → Telegram and press “Link Telegram”.");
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
  const agentReply = async (ctx: Context, text: string, prefix?: string, images?: ChatImage[]) => {
    // Keep "typing…" visible for the whole agent turn (long tool loops take well over 5s).
    const meta = { telegramMessageId: ctx.msg?.message_id ?? 0, ...(images?.length && { images }) };
    const reply = await whileTyping(() => ctx.replyWithChatAction("typing"), () => deps.onText(text, meta));
    for (const chunk of chunkText(prefix ? `${prefix}\n\n${reply}` : reply)) await ctx.reply(chunk);
  };

  // ---------- Voice notes ----------
  const download =
    deps.download ??
    (async (url: string) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`download failed (${res.status})`);
      return new Uint8Array(await res.arrayBuffer());
    });
  bot.on(["message:voice", "message:audio"], async (ctx) => {
    const media = ctx.message.voice ?? ctx.message.audio;
    if (!media) return;
    if (!deps.transcribe) {
      await ctx.reply("Voice notes are off. Turn them on in the dashboard: Connectors → Voice notes.");
      return;
    }
    await ctx.replyWithChatAction("typing").catch(() => {});
    try {
      const file = await ctx.api.getFile(media.file_id);
      // The file URL contains the bot token: never log or show it.
      const audio = await download(`https://api.telegram.org/file/bot${deps.token}/${file.file_path}`);
      const transcript = await deps.transcribe(audio, media.duration ?? 0);
      await agentReply(ctx, voiceText(transcript), heardLine(transcript));
    } catch (err) {
      deps.log.warn({ err: err instanceof VoiceError ? err.message : "voice note failed" }, "voice note");
      await ctx.reply(err instanceof VoiceError ? err.message : "I couldn't get that voice note. Could you send it again, or type it?");
    }
  });

  // ---------- Photos (and images sent as files) ----------
  // Never stored: the agent gets them for this turn; the caption is the user's text.
  const tooBig = () => new ImageError(`That image is over ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Could you send a smaller or compressed one?`);
  const fetchImage = async (ctx: Context, fileId: string, size: number | undefined): Promise<ChatImage> => {
    if (size && size > MAX_IMAGE_BYTES) throw tooBig();
    const file = await ctx.api.getFile(fileId);
    if (file.file_size && file.file_size > MAX_IMAGE_BYTES) throw tooBig();
    // The file URL contains the bot token: never log or show it.
    return toChatImage(await download(`https://api.telegram.org/file/bot${deps.token}/${file.file_path}`));
  };
  type Album = { ctx: Context; caption: string; images: ChatImage[]; extra: number; timer?: ReturnType<typeof setTimeout> };
  const albums = new Map<string, Album>();
  const flushAlbum = (group: string, album: Album) => {
    albums.delete(group);
    const note = album.extra ? `(I looked at the first ${MAX_CHAT_IMAGES} photos.)` : undefined;
    void agentReply(album.ctx, album.caption, note, album.images)
      .then(() => deps.onChange?.())
      .catch(async (err) => {
        deps.log.error({ err: String(err) }, "photo album failed");
        await album.ctx.reply("Sorry, something went wrong on my side. Try again in a moment.").catch(() => {});
      });
  };
  const onImage = async (ctx: Context, fileId: string, size: number | undefined) => {
    const caption = ctx.msg?.caption ?? "";
    const group = ctx.msg?.media_group_id;
    const album = group ? albums.get(group) : undefined;
    if (album && album.images.length >= MAX_CHAT_IMAGES) {
      album.extra++;
      return;
    }
    await ctx.replyWithChatAction("typing").catch(() => {});
    let image: ChatImage;
    try {
      image = await fetchImage(ctx, fileId, size);
    } catch (err) {
      deps.log.warn({ err: err instanceof ImageError ? err.message : "photo download failed" }, "photo");
      await ctx.reply(err instanceof ImageError ? err.message : "I couldn't get that image. Could you send it again?");
      return;
    }
    if (!group) return agentReply(ctx, caption, undefined, [image]);
    // An album: one turn for all its photos, once the last one has arrived.
    const a: Album = album ?? { ctx, caption: "", images: [], extra: 0 };
    albums.set(group, a);
    if (caption && !a.caption) a.caption = caption;
    a.images.push(image);
    clearTimeout(a.timer);
    a.timer = setTimeout(() => flushAlbum(group, a), deps.albumWaitMs ?? 1_500);
  };
  bot.on("message:photo", async (ctx) => {
    const largest = ctx.message.photo.at(-1);
    if (largest) await onImage(ctx, largest.file_id, largest.file_size);
  });
  bot.on("message:document", async (ctx, next) => {
    const doc = ctx.message.document;
    if (!doc.mime_type?.startsWith("image/")) return next();
    await onImage(ctx, doc.file_id, doc.file_size);
  });

  bot.command("start", (ctx) => ctx.reply(helpText("telegram")));
  bot.command("help", (ctx) => ctx.reply(helpText("telegram", typeof ctx.match === "string" ? ctx.match : undefined)));
  bot.command(["new", "newchat", "reset"], async (ctx) => ctx.reply(newChatReply((await startChatSession(deps.db, now(), "telegram")).started)));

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

  bot.command("quiz", async (ctx) => {
    const r = await startQuiz(deps.db, now());
    for (const reply of r.replies) await ctx.reply(reply.text, reply.buttons ? { reply_markup: keyboard(reply.buttons) } : {});
  });

  // ---------- Buttons ----------
  bot.on("callback_query:data", async (ctx) => {
    const r = await handleButton({ db: deps.db, tz, decideApproval: deps.decideApproval, llm: deps.llm }, ctx.callbackQuery.data, now());
    await ctx.answerCallbackQuery(r.toast ? { text: r.toast.slice(0, 190) } : undefined);
    // One press per message: remove the keyboard so a button can't run twice.
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    for (const reply of r.replies) await ctx.reply(reply.text, reply.buttons ? { reply_markup: keyboard(reply.buttons) } : {});
    if (r.follow) await agentReply(ctx, r.follow);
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

  bot.on("message:text", (ctx) => agentReply(ctx, ctx.message.text));

  bot.catch(async (err) => {
    deps.log.error({ err: err.error }, "bot handler failed");
    await err.ctx.reply("Sorry, something went wrong on my side. Try again in a moment.").catch(() => {});
  });

  return bot;
}
