/**
 * Live progress of a chat turn, for the dashboard ("Checking your tasks ✓ 0.4 s", the thinking
 * summary, the reply as it streams). Display only: nothing here is stored or replayed to the model.
 *
 * Privacy: a step carries the tool's name and a short label from the map below, never its
 * arguments or output (tool output is untrusted and may hold personal data).
 */

export type StepStatus = "running" | "ok" | "error";

export type TurnProgress =
  /** A tool call started (`running`) or finished (`ok` / `error`, with its duration). Same `id` for both. */
  | { kind: "step"; id: string; tool: string; label: string; status: StepStatus; ms?: number }
  /** A piece of the model's summarized thinking (Claude) or reasoning (AI SDK providers that emit it). */
  | { kind: "thinking"; delta: string }
  /** A piece of the reply text as it streams. */
  | { kind: "text"; delta: string };

export type OnProgress = (e: TurnProgress) => void;

/** Friendly labels for the tools people see most; everything else gets a readable fallback. */
const LABELS: Record<string, string> = {
  remember: "Saving a memory",
  edit_memory: "Updating a memory",
  retire_memory: "Retiring a memory",
  restore_memory: "Restoring a memory",
  recall: "Searching memory",
  find_related: "Looking for related notes",
  list_insights: "Reading your memories",
  read_conversation: "Reading the conversation",
  list_tasks: "Checking your tasks",
  create_task: "Adding a task",
  update_task: "Updating a task",
  list_goals: "Checking your goals",
  create_goal: "Adding a goal",
  update_goal: "Updating a goal",
  get_day: "Looking at your day",
  replan_day: "Replanning your day",
  reshuffle_day: "Reshuffling your day",
  free_options: "Finding something that fits",
  suggest_next: "Picking what's next",
  schedule_outlook: "Looking at the week ahead",
  pin_block: "Pinning a block",
  unpin_block: "Unpinning a block",
  set_mode: "Setting your mode",
  save_check_in: "Saving a check-in",
  save_note: "Saving a note",
  update_note: "Updating a note",
  update_manual: "Updating your Manual",
  update_profile: "Updating your settings",
  calendar_events: "Checking your calendar",
  find_free_time: "Finding free time",
  sync_calendar: "Syncing your calendar",
  propose_calendar_event: "Proposing a calendar event",
  propose_calendar_change: "Proposing a calendar change",
  propose_focus_blocks: "Proposing focus blocks",
  set_reminder: "Setting a reminder",
  move_reminder: "Moving a reminder",
  cancel_reminder: "Cancelling a reminder",
  list_reminders: "Checking your reminders",
  list_people: "Checking your people",
  person: "Looking someone up",
  meeting_brief: "Preparing a meeting brief",
  log_contact: "Logging a contact",
  learning_status: "Checking your learning",
  save_link: "Saving a link",
  add_learning_item: "Adding to your learning",
  quiz_next: "Picking a recall card",
  quiz_check: "Checking your answer",
  week_review: "Reviewing your week",
  time_report: "Adding up your time",
  usage_report: "Checking AI spend",
  connection_status: "Checking connections",
  list_approvals: "Checking approvals",
  decide_approval: "Deciding an approval",
  run_ritual: "Running a ritual",
  web_search: "Searching the web",
  read_link: "Reading a page",
  list_habits: "Checking your habits",
  habit_today: "Updating a habit",
  list_routines: "Checking your routines",
  get_routine: "Opening a routine",
  watch_list: "Checking your watch list",
  watch_add: "Adding to your watch list",
  list_connected_apps: "Checking connected apps",
  app_tools_search: "Looking through app tools",
  app_call: "Using a connected app",
  tool_search_tool_bm25: "Finding the right tool",
  start_task: "Starting a background task",
  task_status: "Checking background tasks",
  stop_task: "Stopping a background task",
  create_schedule: "Creating a schedule",
  update_schedule: "Updating a schedule",
  pause_schedule: "Pausing a schedule",
  resume_schedule: "Resuming a schedule",
  archive_schedule: "Archiving a schedule",
  run_schedule_now: "Running a schedule now",
  list_schedules: "Checking your schedules",
  save_routine: "Saving a routine",
};

const words = (s: string) => s.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
const titleCase = (s: string) => words(s).replace(/\b\w/g, (c) => c.toUpperCase());

/** A short, safe label for a tool call. Connected apps' tools (`mcp__<app>__<tool>`) read "Using <App>: <tool>". */
export function stepLabel(name: string): string {
  const known = LABELS[name];
  if (known) return known;
  const app = /^mcp__(.+?)__(.+)$/.exec(name);
  if (app) return `Using ${titleCase(app[1]!)}: ${words(app[2]!)}`;
  const w = words(name);
  return w ? w[0]!.toUpperCase() + w.slice(1) : "Working";
}
