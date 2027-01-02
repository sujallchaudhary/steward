/**
 * Deferred tools (server-side tool search with `defer_loading`), Claude API only, behind the
 * dashboard toggle "Load rarely used tools on demand (experimental)" (config `chat.deferTools`,
 * off by default). Adopt it only if `npm run eval` holds its pass rate and cost per message drops.
 *
 * Every tool definition is still sent on every request (the API needs them to search and expand
 * `tool_reference` blocks); deferred ones just stay out of the model's context until a search
 * finds them. Cache safety:
 *   - the array keeps buildTools' order, and the search tool is always appended last, so the
 *     request is byte-identical turn to turn while the setting is unchanged;
 *   - deferred tools carry no `cache_control` (a 400); Steward's breakpoints are on system blocks;
 *   - discovered tools are appended inline by the API, not swapped into `tools`, so the prefix holds.
 * Turning the toggle on or off changes `tools` and costs one cold cache write.
 */
import type { BetaToolSearchToolBm25_20251119 } from "@anthropic-ai/sdk/resources/beta/messages";

/**
 * Always loaded: what most chats touch, what SYSTEM_PROMPT tells the model to reach for without
 * searching, and what the eval scenarios exercise on everyday turns. Everything else (weekly
 * review, quiz, feeds, insights, ops/dashboard tools, calendar proposals, track editing, time
 * reports) is found through search when needed.
 */
export const CORE_TOOLS: ReadonlySet<string> = new Set([
  // tasks and goals
  "create_task", "update_task", "list_tasks", "create_goal", "update_goal", "list_goals",
  // the day
  "get_day", "replan_day", "reshuffle_day", "pin_block", "unpin_block", "free_options", "set_mode",
  // profile and memory (onboarding + "remember this")
  "update_profile", "update_manual", "remember", "retire_memory",
  // second brain
  "save_note", "recall",
  // reminders
  "set_reminder", "list_reminders", "move_reminder", "cancel_reminder",
  // learning, everyday part
  "save_link", "learning_status", "update_learning_item",
  // web
  "web_search",
  // learned routines: listed in the state snapshot, so fetching the steps must not need a search
  "get_routine",
  // calendar, read
  "calendar_events",
  // background work: starting a task or a schedule is how a chat request becomes background work (the rest is found by search)
  "start_task", "create_schedule",
]);

/** BM25: natural-language queries match how the user phrases requests and how tools are described. */
export const TOOL_SEARCH: BetaToolSearchToolBm25_20251119 = { type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" };

/**
 * The chat's tool list. With `deferRare` off it is `tools` unchanged. With it on, every tool not
 * in CORE_TOOLS gets `defer_loading: true` and the search tool is appended (only if something was
 * deferred). Tools are built fresh per request, so setting the flag in place is safe.
 */
export function chatTools<T extends { name: string; defer_loading?: boolean }>(tools: T[], opts: { deferRare: boolean }): Array<T | BetaToolSearchToolBm25_20251119> {
  if (!opts.deferRare) return tools;
  let deferred = 0;
  for (const t of tools) {
    if (CORE_TOOLS.has(t.name)) continue;
    t.defer_loading = true;
    deferred++;
  }
  return deferred ? [...tools, TOOL_SEARCH] : tools;
}
