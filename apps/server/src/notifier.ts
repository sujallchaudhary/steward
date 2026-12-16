import type { Button, Notifier } from "@steward/brain";
import type { Bot } from "grammy";
import type { Logger } from "pino";
import { chunkText } from "./bot.ts";

export const keyboard = (buttons?: Button[][]) =>
  buttons?.length ? { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } : undefined;

/**
 * Sends proactive messages to the owner's chat. Buttons go on the last chunk.
 * The bot and chat are looked up on each send: both can change from the dashboard at runtime.
 */
export function createNotifier(bot: () => Bot | undefined, chatId: () => number | undefined, log: Logger): Notifier {
  return {
    async send(text, buttons) {
      const b = bot();
      const chat = chatId();
      if (!b || chat === undefined) {
        log.warn(b ? "cannot send proactive message: no Telegram chat linked" : "cannot send proactive message: Telegram isn't set up");
        return undefined;
      }
      const chunks = chunkText(text);
      let id: number | undefined;
      for (const [i, chunk] of chunks.entries()) {
        const msg = await b.api.sendMessage(chat, chunk, i === chunks.length - 1 ? { reply_markup: keyboard(buttons) } : {});
        id = msg.message_id;
      }
      return id;
    },
  };
}
