import type { Button, Notifier } from "@steward/brain";
import type { Bot } from "grammy";
import type { Logger } from "pino";
import { chunkText } from "./bot.ts";

export const keyboard = (buttons?: Button[][]) =>
  buttons?.length ? { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } : undefined;

/** Sends proactive messages to the owner's chat. Buttons go on the last chunk. */
export function createNotifier(bot: Bot, chatId: number | undefined, log: Logger): Notifier {
  return {
    async send(text, buttons) {
      if (chatId === undefined) {
        log.warn("cannot send proactive message: TELEGRAM_ALLOWED_CHAT_ID not set");
        return undefined;
      }
      const chunks = chunkText(text);
      let id: number | undefined;
      for (const [i, chunk] of chunks.entries()) {
        const msg = await bot.api.sendMessage(chatId, chunk, i === chunks.length - 1 ? { reply_markup: keyboard(buttons) } : {});
        id = msg.message_id;
      }
      return id;
    },
  };
}
