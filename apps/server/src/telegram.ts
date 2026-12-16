/**
 * The Telegram bot's lifecycle, driven by dashboard settings: (re)start when the token changes,
 * stop when it's removed, and link the owner's chat with a one-time code instead of a chat id in .env.
 */
import { randomBytes } from "node:crypto";
import { Bot } from "grammy";
import type { Logger } from "pino";
import type { RuntimeConfig } from "./config.ts";

export interface TelegramStatus {
  state: "off" | "starting" | "running" | "error";
  username?: string;
  error?: string;
  chatLinked: boolean;
  chatLockedByEnv: boolean;
}

const LINK_TTL = 15 * 60_000;

export class TelegramRuntime {
  private bot?: Bot;
  private token?: string;
  private state: TelegramStatus["state"] = "off";
  private username?: string;
  private error?: string;
  private codes = new Map<string, number>();
  /** Serialises apply() calls so two quick saves can't start two pollers. */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private make: (token: string) => Bot,
    private config: RuntimeConfig,
    private log: Logger,
  ) {}

  /** The running bot (for sending), if any. */
  current(): Bot | undefined {
    return this.state === "running" ? this.bot : undefined;
  }

  /** Bring the bot in line with the current token. Never throws: problems show in status(). */
  apply(): Promise<void> {
    this.chain = this.chain.then(() => this.applyNow()).catch((err) => this.log.error({ err: String(err) }, "telegram apply failed"));
    return this.chain;
  }

  private async applyNow(): Promise<void> {
    const token = this.config.get("telegram").botToken;
    if (token === this.token && this.bot) return;
    await this.stop();
    this.token = token;
    if (!token) return;
    const bot = this.make(token);
    this.bot = bot;
    this.state = "starting";
    this.error = undefined;
    try {
      await bot.init();
      this.username = bot.botInfo.username;
    } catch (err) {
      if (this.bot === bot) {
        this.bot = undefined;
        this.state = "error";
        this.error = errorText(err);
      }
      this.log.error({ err: this.error }, "telegram bot token rejected");
      return;
    }
    this.state = "running";
    // Polling problems (outage, token revoked) must not take down the dashboard, API or jobs.
    bot
      .start({ onStart: (me) => this.log.info(`telegram bot @${me.username} polling`) })
      .catch((err) => {
        if (this.bot !== bot) return;
        this.state = "error";
        this.error = errorText(err);
        this.log.error({ err: this.error }, "telegram bot stopped; dashboard, API and jobs keep running");
      });
  }

  async stop(): Promise<void> {
    const b = this.bot;
    this.bot = undefined;
    this.state = "off";
    this.username = undefined;
    if (b) await b.stop().catch(() => {});
  }

  /** A one-time code (and t.me deep link) that links the chat it's sent from. */
  createLinkCode(now = Date.now()): { code: string; url: string | null; expiresInMin: number } {
    for (const [c, exp] of this.codes) if (exp < now) this.codes.delete(c);
    const code = randomBytes(9).toString("base64url").replace(/[-_]/g, "x");
    this.codes.set(code, now + LINK_TTL);
    return { code, url: this.username ? `https://t.me/${this.username}?start=link-${code}` : null, expiresInMin: LINK_TTL / 60_000 };
  }

  async consumeLinkCode(code: string, chatId: number, now = Date.now()): Promise<boolean> {
    const exp = this.codes.get(code);
    if (exp === undefined || exp < now) return false;
    this.codes.delete(code);
    try {
      await this.config.update("telegram", { chatId }, { internal: true });
      return true;
    } catch (err) {
      this.log.warn({ err: String(err) }, "could not link telegram chat");
      return false;
    }
  }

  status(): TelegramStatus {
    return {
      state: this.state,
      username: this.username,
      error: this.error,
      chatLinked: this.config.get("telegram").chatId !== undefined,
      chatLockedByEnv: this.config.isEnvLocked("telegram", "chatId"),
    };
  }
}

/** Check a token with Telegram before saving it. Returns the bot's username. */
export async function validateBotToken(token: string): Promise<string> {
  const bot = new Bot(token);
  await bot.init();
  return bot.botInfo.username ?? "your bot";
}

function errorText(err: unknown): string {
  const s = err instanceof Error ? err.message : String(err);
  return /401|unauthorized/i.test(s) ? "Telegram rejected the bot token" : s.slice(0, 200);
}
