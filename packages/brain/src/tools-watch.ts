/**
 * Watch-list tools: standing instructions the reflective heartbeat (heartbeat.ts) keeps an eye on
 * ("nudge me if I haven't exercised by 6pm", "call mom this week"). Adding needs a verbatim quote
 * from the user's own recent message (same guardrail as memory writes), so injected text can't plant
 * instructions. Classified in tools.ts: watch_list is read-only; watch_add/watch_remove stay off MCP.
 */
import { type WatchItem, activeWatchItems, addWatchItem, archiveWatchItem, getProfile, localDate, quoteIsFromUser, shortId } from "@steward/core";
import { z } from "zod";
import { type ToolContext, defineTool, guard, ownerMessages, quoteRefusal } from "./tools.ts";

export const fmtWatch = (w: WatchItem, tz: string) =>
  `${shortId(w.id)} · ${w.text} · since ${localDate(w.createdAt, tz)}${w.active ? "" : ` · archived ${w.archivedAt ? localDate(w.archivedAt, tz) : ""}`}`;

export function watchTools(ctx: Pick<ToolContext, "db" | "now" | "background">) {
  const { db, now } = ctx;
  return [
    defineTool({
      name: "watch_add",
      description:
        'Add a standing instruction to the watch list, for things to keep an eye on with no fixed time ("nudge me if I haven\'t exercised by 6pm", "make sure I call mom this week", "tell me if I keep working past midnight"). A reflective check-in looks at the list a few times a day and only speaks up when it matters. Exact times are set_reminder; things to do are tasks.',
      inputSchema: z.object({
        text: z.string().min(3).max(300).describe("The instruction, short, in the user's terms"),
        user_quote: z.string().min(3).describe("Verbatim words from the user's own recent message asking for this"),
      }),
      run: (i) =>
        guard(async () => {
          const userMsgs = await ownerMessages(ctx);
          // Guardrail: standing instructions must come from the user's own words (blocks injected ones); in a background run, the task's request.
          if (!quoteIsFromUser(i.user_quote, userMsgs.map((m) => m.content))) {
            throw quoteRefusal(ctx, "user_quote", "user_quote must be a verbatim quote from one of the user's recent messages. Ask the user if unsure.");
          }
          const source = [...userMsgs].reverse().find((m) => quoteIsFromUser(i.user_quote, [m.content]));
          const w = await addWatchItem(db, { text: i.text, quote: i.user_quote, sourceMessageId: source?.id ?? null, source: "chat" }, now());
          return `Watching: ${fmtWatch(w, (await getProfile(db)).timezone)}`;
        }),
    }),

    defineTool({
      name: "watch_list",
      description: "The watch list: standing instructions the reflective check-in keeps an eye on (with ids).",
      inputSchema: z.object({}),
      run: () =>
        guard(async () => {
          const tz = (await getProfile(db)).timezone;
          const items = await activeWatchItems(db);
          return items.length ? items.map((w) => `• ${fmtWatch(w, tz)}`).join("\n") : "The watch list is empty.";
        }),
    }),

    defineTool({
      name: "watch_remove",
      description: "Stop watching something (archives it; nothing is deleted). Use the id from watch_list.",
      inputSchema: z.object({ id: z.string().describe("Watch item short id") }),
      run: (i) =>
        guard(async () => {
          const w = await archiveWatchItem(db, i.id, now());
          return `No longer watching: ${w.text}`;
        }),
    }),
  ];
}
