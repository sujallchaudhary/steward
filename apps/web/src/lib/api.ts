/** Typed client for the Steward server API (cookie session). */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The full JSON error body (e.g. `suggestedProvider` on a 422 from /api/models/connections). */
    public data: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  // Dev-only fixtures for the model routes (VITE_MOCK_MODELS=1 at build time, see lib/models-mock.ts).
  // __MOCK_MODELS__ is a compile-time constant, so a normal build drops this branch and the mock chunk.
  if (typeof __MOCK_MODELS__ !== "undefined" && __MOCK_MODELS__ && path.startsWith("/api/models")) {
    const { mockModelsRequest } = await import("./models-mock.ts");
    return mockModelsRequest<T>(method, path, body);
  }
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string } & Record<string, unknown>;
    throw new ApiError(res.status, data.error ?? res.statusText, data);
  }
  return (await res.json()) as T;
}

export const api = {
  get: <T>(p: string) => request<T>("GET", p),
  post: <T>(p: string, b?: unknown) => request<T>("POST", p, b ?? {}),
  patch: <T>(p: string, b: unknown) => request<T>("PATCH", p, b),
  put: <T>(p: string, b: unknown) => request<T>("PUT", p, b),
  del: <T>(p: string) => request<T>("DELETE", p),
};

// ---------- Shapes (dates arrive as ISO strings) ----------
export type Energy = "low" | "medium" | "high";
export type TaskKind = "task" | "commitment" | "follow_up";
export type TaskStatus = "inbox" | "next" | "scheduled" | "waiting" | "done" | "dropped";

export interface Task {
  id: string;
  title: string;
  notes: string | null;
  goalId: string | null;
  kind: TaskKind;
  status: TaskStatus;
  dueAt: string | null;
  scheduledFor: string | null;
  estMin: number | null;
  energy: Energy | null;
  person: string | null;
  recurrence: string | null;
  priority: number;
  snoozedUntil: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ReminderStatus = "pending" | "sent" | "done" | "cancelled" | "missed";
/** A reminder (fires at an exact minute; kind "prompt" = Steward answers the instruction then). */
export interface Reminder {
  id: string;
  text: string;
  fireAt: string;
  recurrence: string | null;
  seriesId: string | null;
  taskId: string | null;
  kind: "message" | "prompt";
  status: ReminderStatus;
  claimedAt: string | null;
  deliveredAt: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
}
export interface RemindersOverview {
  upcoming: Reminder[];
  recent: Reminder[];
}

export interface Goal {
  id: string;
  title: string;
  why: string | null;
  area: string | null;
  horizon: "week" | "quarter" | "year" | "someday";
  status: "active" | "paused" | "done" | "dropped";
  weeklyTargetMin: number | null;
  lastTouchedAt: string | null;
  createdAt: string;
}

export type NoteKind = "thought" | "idea" | "decision" | "learning" | "question" | "reference";
export interface Note {
  id: string;
  kind: NoteKind;
  title: string;
  body: string;
  rationale: string | null;
  tags: string[];
  goalId: string | null;
  archived: boolean;
  createdAt: string;
  /** Saved by a background task (source "task"). */
  agentTaskId?: string | null;
  /** Its text repeats app/web/tool output the task read. */
  fromUntrusted?: boolean;
}

export interface CalendarEvent {
  id: string;
  summary: string | null;
  start: string;
  end: string;
  allDay: boolean;
  busy: boolean;
}

export interface Mode {
  kind: "focus" | "break" | "off" | "paused" | "sleep";
  note: string | null;
  until: string | null;
}

export interface PlanPriority {
  taskId?: string;
  title: string;
  why?: string;
}

export type FreeOption =
  | { kind: "task"; task: Task; minutes: number; reason: string }
  | { kind: "goal"; goal: Goal; minutes: number; reason: string }
  | { kind: "learn"; item: LearningItem; minutes: number; reason: string }
  | { kind: "rest"; minutes: number; reason: string };

export interface Settings {
  /** What to call the user (sidebar, greetings). */
  displayName?: string;
  wakeTime: string;
  sleepTime: string;
  morningBriefTime: string;
  eveningCheckoutTime: string;
  quietHours: { start: string; end: string };
  nudgeBudget: number;
  weekStartsOn: 0 | 1;
  weeklyReviewDay: number;
  weeklyReviewTime: string;
  mutedNudgeTypes: string[];
  digestDay: number;
  digestTime: string;
  /** Rhythm overrides; absent or null = learned from data. */
  lunchStart?: string | null;
  lunchMinutes?: number | null;
  workEndTime?: string | null;
  /** Spaced recall: max reviews per local day, and the recall probability FSRS aims for (0.80-0.97). */
  recallDailyCap?: number;
  recallRetention?: number;
  /** Reflective check-ins (absent = on) and at most this many a day (1-6, absent = 6). */
  reflectiveCheckins?: boolean;
  maxBeatsPerDay?: number;
  /** Per-weekday working hours keyed MO..SU ("HH:mm"); null = no work that day; a missing day = learned. */
  workHours?: Partial<Record<WeekdayCode, { start: string; end: string } | null>> | null;
  /** Minutes kept free right after each calendar event. */
  postMeetingBufferMin?: number;
}

/** GET /api/heartbeats: one row per reflective check-in that passed the gate. */
export interface Heartbeat {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  outcome: "silent" | "finding" | "skipped" | "error" | null;
  costUsd: number;
  summary: string | null;
  matterId: string | null;
}
export interface HeartbeatsResponse {
  enabled: boolean;
  maxPerDay: number;
  today: number;
  beats: Heartbeat[];
}

/** GET /api/watch: the user's standing instructions for the reflective check-in. */
export interface WatchItem {
  id: string;
  text: string;
  quote: string | null;
  source: string;
  active: boolean;
  createdAt: string;
  archivedAt: string | null;
}
export type WeekdayCode = "SU" | "MO" | "TU" | "WE" | "TH" | "FR" | "SA";

/** A habit (server: core/services/habits.ts): a soft recurring block in the timetable. */
export interface Habit {
  id: string;
  title: string;
  /** "daily" | "weekdays" | "weekly:MO,WE,FR" */
  days: string;
  idealTime: string | null;
  windowStart: string | null;
  windowEnd: string | null;
  minMin: number;
  maxMin: number;
  energy: "low" | "medium" | "high";
  active: boolean;
  /** Local date the user marked it done or skipped (off that day's timetable), and which. */
  clearedOn: string | null;
  clearedAs: "done" | "skipped" | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export type RhythmSource = "override" | "calendar" | "activity" | "default";
/** Lunch and end of work as the timetable uses them (minutes of the day), and what the data alone says. */
export interface Rhythm {
  lunch: { start: number; minutes: number; source: RhythmSource };
  workEnd: { minute: number; source: Exclude<RhythmSource, "calendar"> };
  learned: {
    lunch: { start: number; minutes: number; days: number; source: "calendar" | "activity" } | null;
    workEnd: { minute: number; days: number } | null;
  };
}

export interface Overview {
  profile: { timezone: string; settings: Settings; onboarded: boolean };
  day: {
    date: string;
    minuteNow: number;
    mode: Mode | null;
    events: CalendarEvent[];
    gaps: Array<{ start: number; end: number }>;
    plan: { version: number; priorities: PlanPriority[]; rationale: string | null; schedule: Schedule | null } | null;
    completedToday: Array<{ title: string; completedAt: string }>;
    dueNow: Task[];
    waitingOn: Task[];
    neglectedGoals: Goal[];
    ranked: Array<Task & { urgency: number }>;
    activity: ActivitySummary;
  };
  free: FreeOption[];
  spend: { today: number; budget: number };
}

export interface Matter {
  id: string;
  key: string;
  type: string;
  state: "open" | "offered" | "snoozed" | "resolved" | "dismissed";
  impact: "low" | "medium" | "high";
  deadline: string | null;
  summary: string;
  prepared: string | null;
  taskId: string | null;
  nextCheck: string | null;
  snoozedUntil: string | null;
  offeredAt: string | null;
  feedback: "useful" | "not_useful" | null;
  updatedAt: string;
}

export interface UsageRow {
  day: string;
  route: string;
  costUsd: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface ToolCall {
  id: number;
  tool: string;
  input: unknown;
  ok: boolean;
  result: string;
  createdAt: string;
}

export interface Connector {
  id: string;
  name: string;
  status: "connected" | "disconnected" | "needs_setup" | "needs_reconnect" | "unavailable" | "coming_soon";
  detail: string;
  meta?: {
    calendars?: string[];
    lastSyncAt?: string | null;
    lastError?: string | null;
    timeBlocking?: boolean;
    /** Google: the redirect URI this browser's sign-in uses (own client). */
    redirectUri?: string;
    /** Google: an explicit address (PUBLIC_URL or Settings → General) that decides the redirect; null = the browser's address. */
    publicUrl?: { url: string; source: "env" | "dashboard" } | null;
    /** Google: which OAuth client signs in ("shared" = built-in Sign in with Google), null = none yet. */
    clientKind?: "own" | "shared" | null;
    sharedAvailable?: boolean;
    ownLockedByEnv?: boolean;
    /** YouTube: sign-in possible / signed in, and the followed playlist (no sign-in needed). */
    googleSignIn?: boolean;
    googleConnected?: boolean;
    playlistId?: string | null;
    chatLinked?: boolean;
    chatLockedByEnv?: boolean;
    botState?: "off" | "starting" | "running" | "error";
    whatsapp?: WhatsAppStatus;
  };
}

export interface WhatsAppStatus {
  state: "off" | "unlinked" | "linking" | "connecting" | "open" | "error";
  qr?: string;
  pairingCode?: string;
  linkedNumber?: string;
  error?: string;
  ownerNumber?: string;
}

/** Dashboard-managed settings (server: apps/server/src/config.ts). Secret values are never sent. */
export interface ConfigField {
  key: string;
  label: string;
  type: "text" | "secret" | "select" | "number";
  env: string;
  source: "env" | "dashboard" | "default" | "unset";
  isSet: boolean;
  value: string | number | null;
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  help?: string;
  showIf?: { key: string; in: string[] };
  /** Suggested values depending on another field (e.g. models per provider); "Other…" allows any. */
  choices?: { key: string; byValue: Record<string, Array<{ value: string; label: string }>> };
}
export type ConfigSection = "server" | "telegram" | "claude" | "chat" | "embeddings" | "google" | "youtube" | "nace" | "limits" | "whatsapp" | "voice" | "exa" | "firecrawl" | "updates";
/** GET /api/public-url: Steward's address (Settings → General → Public address). */
export interface PublicUrlView {
  explicit: string | null;
  source: "env" | "dashboard" | null;
  /** The address this browser is using now. */
  detected: string | null;
  lastSeen: { origin: string; at: string | null } | null;
  /** What sign-ins from this browser use. */
  effective: string;
  /** What links sent in chat use. */
  background: string;
}

export interface ConfigResponse {
  sections: Partial<Record<ConfigSection, ConfigField[]>>;
}

/** GET /api/updates (apps/server/src/updates.ts). `notes` is untrusted plain text: render it as text only. */
export interface AutoUpdateStatus {
  enabled: boolean;
  policy: "patch" | "minor" | "all";
  scheduler: string | null;
  at: string | null;
  command: string | null;
  lastRun: string | null;
  lastResult: "updated" | "up-to-date" | "skipped" | "failed" | "rolled-back" | "rollback-failed" | "check-failed" | null;
  message: string | null;
  from: string | null;
  to: string | null;
  backup: string | null;
}
export interface UpdatesView {
  current: string;
  build: "release" | "dev";
  latest: string | null;
  available: boolean;
  url: string | null;
  notes: string;
  publishedAt: string | null;
  checkedAt: string | null;
  error: "offline" | "rate-limited" | "no-releases" | "bad-response" | null;
  checks: "on" | "off";
  autoUpdate: AutoUpdateStatus | null;
  how: "installer" | "compose-source" | "unknown";
}

/** GET /api/setup (apps/server/src/setup.ts): first-run "Get started" progress. */
export interface SetupStatus {
  steps: Array<{ id: "profile" | "ai" | "chat"; done: boolean }>;
  extras: Array<{ id: "google" | "voice" | "exa"; done: boolean }>;
  complete: boolean;
  finished: boolean;
  displayName: string | null;
  timezone: string;
}

export interface SettingsResponse {
  timezone: string;
  settings: Settings;
  manualMd: string;
  onboarded: boolean;
  rhythm: Rhythm;
}

export interface ActivitySummary {
  day: string;
  byCategory: Array<{ category: string; label: string; kind: "productive" | "neutral" | "leisure"; minutes: number }>;
  bySource: Record<string, number>;
  top: Array<{ name: string; kind: "app" | "domain"; source: string; category: string | null; minutes: number }>;
  slots: Array<{ start: number; category: string | null; seconds: number }>;
  trackedMinutes: number;
  coverage: number;
  untracked: Array<{ start: number; end: number }>;
  firstActivity: string | null;
  lastActivity: string | null;
  leisureMinutes: number;
  intentionalLeisureMinutes: number;
  unplannedLeisureMinutes: number;
}

export interface Device {
  id: string;
  name: string;
  kind: "mac" | "ios" | "mcp";
  scope: "read" | "full";
  lastSeenAt: string | null;
  status: "ok" | "stale" | "never" | "degraded";
  health: { sources?: Record<string, { status: "ok" | "stale" | "error" | "missing"; detail?: string; lastEventAt?: string | null }>; agentVersion?: string };
  createdAt: string;
}

export const CATEGORY_META: Record<string, { label: string; kind: "productive" | "neutral" | "leisure" }> = {
  deep_work: { label: "Deep work", kind: "productive" },
  learning: { label: "Learning", kind: "productive" },
  health: { label: "Health & exercise", kind: "productive" },
  meetings: { label: "Meetings", kind: "neutral" },
  communication: { label: "Communication", kind: "neutral" },
  admin: { label: "Admin & errands", kind: "neutral" },
  other: { label: "Other", kind: "neutral" },
  private: { label: "Private", kind: "neutral" },
  entertainment: { label: "Entertainment", kind: "leisure" },
  social_media: { label: "Social media", kind: "leisure" },
  news: { label: "News & browsing", kind: "leisure" },
};

export type LearningStatus = "suggested" | "backlog" | "queued" | "in_progress" | "done" | "dropped" | "rejected";
export interface LearningItem {
  id: string;
  trackId: string | null;
  url: string | null;
  title: string;
  author: string | null;
  siteName: string | null;
  description: string | null;
  note: string | null;
  reason: string | null;
  type: "video" | "article" | "course" | "book" | "paper" | "project" | "podcast" | "other";
  estMin: number | null;
  status: LearningStatus;
  source: string;
  takeaway: string | null;
  rating: number | null;
  /** 0-based roadmap milestone the item serves. */
  milestoneIndex: number | null;
  sessionGoal: string | null;
  checkQuestions: string[];
  recallQuestion: string | null;
  finishedAt: string | null;
  createdAt: string;
}
export interface Track {
  id: string;
  title: string;
  why: string | null;
  goalId: string | null;
  status: "active" | "paused" | "done" | "dropped";
  roadmap: Array<{ title: string; done: boolean }>;
}
export interface LearningResponse {
  overview: {
    tracks: Array<
      Track & {
        queued: number;
        backlog: number;
        doneThisWeek: number;
        lastProgressAt: string | null;
        currentMilestone: number | null;
        /** Per roadmap milestone (same order). */
        milestoneItems: Array<{ open: number; done: number }>;
      }
    >;
    untriaged: number;
    staleBacklog: number;
    suggested: number;
    finishedThisWeek: number;
  };
  tracks: Track[];
  items: LearningItem[];
  takeaways: LearningItem[];
}

export interface WeekMetrics {
  weekStart: string;
  days: Array<{ day: string; trackedMinutes: number; coverage: number; productive: number; neutral: number; leisure: number; unplannedLeisure: number; plannedPriorities: number; prioritiesDone: number; tasksDone: number; energy: number | null }>;
  byCategory: Array<{ category: string; label: string; minutes: number }>;
  totals: { tracked: number; productive: number; leisure: number; unplannedLeisure: number; intentionalLeisure: number; tasksDone: number };
  plans: { daysPlanned: number; priorities: number; prioritiesDone: number };
  commitments: { keptOnTime: number; late: number; missed: Array<{ title: string; person: string | null }> };
  goals: Array<{ id: string; title: string; weeklyTargetMin: number | null; focusMinutes: number; tasksDone: number; learningDone: number; lastTouchedAt: string | null }>;
  learning: { finished: Array<{ title: string; takeaway: string | null; track: string | null }>; learningMinutes: number; tracks: Array<{ title: string; milestonesDone: number; milestones: number }> };
  nudges: Array<{ type: string; sent: number; accepted: number; snoozed: number; dismissed: number; ignored: number }>;
  leisureByHour: number[];
  driftCheckIns: number;
  avgEnergy: number | null;
}
export interface Insight {
  id: string;
  text: string;
  evidence: string | null;
  status: "proposed" | "confirmed" | "rejected" | "expired";
  createdAt: string;
}
export interface WeeklyPlan {
  weekStart: string;
  priorities: Array<{ title: string; why?: string; goalId?: string }>;
  accepted: boolean;
}
export interface ReviewResponse {
  weekStart: string;
  days: string[];
  metrics: WeekMetrics;
  review: { id: string; contentMd: string; createdAt: string } | null;
  plans: { thisWeek: WeeklyPlan | null; nextWeek: WeeklyPlan | null };
  insights: Insight[];
  history: Array<{ id: string; periodStart: string }>;
}

export interface ChatMessage {
  id: number;
  role: "user" | "assistant";
  content: string;
  source: "chat" | "proactive";
  createdAt: string;
  /** Agent replies only: the turn's trace and the user's rating of it. */
  traceId?: string;
  feedback?: Feedback | null;
  feedbackNote?: string | null;
  /** Agent replies only: the turn's tool steps (labels and durations, never arguments or output). */
  steps?: Array<{ label: string; ok: boolean; ms?: number }>;
}

// ---------- Chat turns (server: apps/server/src/chat-turns.ts) ----------
export type StepStatus = "running" | "ok" | "error";
export interface TurnStep {
  id: string;
  tool: string;
  label: string;
  status: StepStatus;
  ms?: number;
}
export type TurnStatus = "running" | "done" | "error" | "stopped";
export interface TurnSnapshot {
  id: string;
  status: TurnStatus;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
  steps: TurnStep[];
  /** Only while running: the thinking summary and the reply so far. Display only, never stored. */
  thinking: string;
  text: string;
  reply: string | null;
  error: string | null;
}
/** SSE `event: turn` payloads. Deltas carry `at`, the length before them. */
export type TurnEvent =
  | { turnId: string; kind: "start"; startedAt: string }
  | { turnId: string; kind: "step"; step: TurnStep }
  | { turnId: string; kind: "thinking" | "text"; delta: string; at: number }
  | { turnId: string; kind: "done"; status: "done" | "stopped"; reply: string }
  | { turnId: string; kind: "error"; error: string };
/** POST /api/chat: 202 with a turn, or an instant reply (/help, /new). */
export type ChatStart = { turnId: string; turn: TurnSnapshot } | { reply: string; newSession?: boolean };

export type Feedback = "up" | "down";

/** One agent turn (GET /api/traces). */
export interface Trace {
  id: string;
  createdAt: string;
  channel: "telegram" | "whatsapp" | "dashboard" | "job";
  route: string;
  model: string | null;
  userMessageId: number | null;
  assistantMessageId: number | null;
  tools: Array<{ name: string; ok: boolean }>;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  durationMs: number;
  stopReason: string | null;
  retrieved: string[];
  error: string | null;
  feedback: Feedback | null;
  feedbackNote: string | null;
  feedbackAt: string | null;
}

/** Per local day, from traces (GET /api/traces/stats). */
export interface TraceDay {
  day: string;
  turns: number;
  costUsd: number;
  costPerTurn: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thumbsUp: number;
  thumbsDown: number;
  errors: number;
}

/** Chat turns per day and model (GET /api/traces/stats → byModel). */
export interface TraceModelDay {
  day: string;
  model: string;
  turns: number;
  costUsd: number;
  costPerTurn: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface TraceWindow {
  turns: number;
  costUsd: number;
  costPerTurn: number | null;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** cache writes / (reads + writes); null without cache use. */
  cacheWriteShare: number | null;
}

/** GET /api/traces/stats */
export interface TraceStats {
  rows: TraceDay[];
  byModel: TraceModelDay[];
  /** Rolling last 7 days vs the 7 before. */
  compare: { current: TraceWindow; previous: TraceWindow };
}

export interface EvalResult {
  passed: number;
  total: number;
  costUsd: number;
  at: string;
}

/** GET /api/config/chat-model */
export interface ChatModelView {
  provider: string;
  applies: boolean;
  deferAvailable: boolean;
  model: string;
  modelLocked: boolean;
  deferTools: boolean;
  deferLocked: boolean;
  env: { model: string; deferTools: string };
  tiers: Array<{
    tier: "best" | "balanced" | "economy";
    model: string;
    label: string;
    hint: string;
    price: { input: number; output: number; cacheRead: number } | null;
    eval: EvalResult | null;
    evalDeferred: EvalResult | null;
  }>;
  customEval: EvalResult | null;
}

/** GET /api/models/catalog (model connection types are further down, next to `modelsApi`). */
export interface ModelsCatalog {
  providers: ProviderEntry[];
}

/** An active failure alert (GET /api/alerts): shown as a dashboard banner until it clears or is dismissed. */
export interface Problem {
  key: string;
  kind: "job" | "telegram" | "whatsapp" | "google" | "budget" | "chatgpt";
  title: string;
  detail: string;
  since: string;
  notified: boolean;
}

export interface Approval {
  id: string;
  kind: string;
  summary: string;
  status: "pending" | "declined" | "executing" | "executed" | "failed" | "expired" | "uncertain";
  result: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface Feed {
  id: string;
  url: string;
  title: string;
  trackId: string | null;
  lastFetchedAt: string | null;
  lastError: string | null;
}

/** Something Steward remembers about you (server: core/services/memory.ts). */
export type MemoryKind = "fact" | "preference" | "pattern" | "person" | "routine" | "plan";
export interface Memory {
  id: string;
  text: string;
  kind: MemoryKind;
  status: "proposed" | "confirmed" | "rejected" | "expired";
  source: string;
  quote: string | null;
  evidence: string | null;
  evidenceCount: number;
  supersededBy: string | null;
  replacesId: string | null;
  retiredReason: string | null;
  expiresAt: string | null;
  validFrom: string;
  validTo: string | null;
  createdAt: string;
  /** Saved by a background task (source "task"): confirmed without a quote. */
  agentTaskId?: string | null;
  /** Its text repeats app/web/tool output the task read (shown with a warning badge). */
  fromUntrusted?: boolean;
}
export interface MemoryResponse {
  pending: Memory[];
  current: Memory[];
  archive: Memory[];
  /** The longer Manual of Me (edited in Settings). */
  manualMd: string;
}

/** Today's timetable (server: core/services/schedule.ts). Minutes are local minutes of the day. */
export interface ScheduleBlock {
  start: number;
  end: number;
  title: string;
  /** "free" = a pinned "keep this time free" block. */
  kind: "priority" | "due" | "task" | "learning" | "habit" | "lunch" | "free";
  energy: "low" | "medium" | "high";
  taskId?: string;
  learningItemId?: string;
  habitId?: string;
  part?: string;
  /** Pinned to this time by the user; unpin with POST /api/schedule/pins/:pinId/unpin. */
  pinned?: boolean;
  pinId?: string;
  /** Why the scheduler put it here, e.g. "peak energy · due 17:00 · 2 h slack". */
  why?: string;
}
export interface Schedule {
  blocks: ScheduleBlock[];
  unscheduled: Array<{ key: string; title: string; minutes: number; reason: string }>;
  /** Habits that didn't fit today (soft, not a failure). */
  skipped?: Array<{ key: string; title: string; habitId?: string; reason: string }>;
  /** E.g. a pin that overlaps a calendar event. */
  warnings?: string[];
  freeMinutes: number;
  plannedMinutes: number;
  pace: {
    multiplier: number;
    samples: number;
    byType?: Array<{ key: string; label: string; multiplier: number; samples: number; items: number }>;
  };
  energy: { source: "learned" | "default"; bestHours: string };
  rhythm?: {
    lunch: { start: number; minutes: number; source: RhythmSource } | null;
    workEnd: { minute: number; source: Exclude<RhythmSource, "calendar"> };
    /** Today's working hours from Settings; null = a day off from work. */
    workHours?: { start: number; end: number } | null;
  };
  builtAt: string;
  from: number;
}

// ---------- The week ahead (GET /api/outlook) ----------
export interface OutlookUnscheduled {
  key: string;
  title: string;
  minutes: number;
  reason: string;
  taskId?: string;
}
export interface OutlookDay {
  /** Local date "YYYY-MM-DD". Tentative: never on the calendar. */
  date: string;
  blocks: ScheduleBlock[];
  unscheduled: OutlookUnscheduled[];
  freeMinutes: number;
  plannedMinutes: number;
}
export type RiskStatus = "on_track" | "at_risk" | "wont_fit";
export interface DeadlineRisk {
  taskId: string;
  title: string;
  due: string;
  status: RiskStatus;
  remainingMin: number;
  focusedMin: number;
  freeBeforeMin: number;
  demandBeforeMin: number;
  slackMin: number;
  firstSlot?: { date: string; minute: number };
}
export interface Outlook {
  today: { date: string; plannedMinutes: number; freeMinutes: number; unscheduled: Schedule["unscheduled"] } | null;
  days: OutlookDay[];
  wontFit: Array<OutlookUnscheduled & { date: string }>;
  computedAt: string;
  risks: DeadlineRisk[];
}

// ---------- Spaced recall ----------
export type RecallRating = "again" | "hard" | "good" | "easy";
export interface DueRecallCard {
  id: string;
  prompt: string;
  /** "main", a lens (cause, contrast, example, application) or a split part. */
  lens: string;
  itemId: string;
  itemTitle: string;
  trackId: string | null;
  trackTitle: string | null;
  dueAt: string;
  reps: number;
  lapses: number;
  retrievability: number | null;
}
export interface TrackRetention {
  trackId: string | null;
  trackTitle: string | null;
  cards: number;
  reviewed: number;
  due: number;
  retention: number | null;
  /** Sum of recall probabilities over active cards. */
  retained: number;
  /** Share of reviews in the last 30 days not rated "again". */
  trueRetention: number | null;
  reviews30: number;
}
export interface LeechCard {
  id: string;
  prompt: string;
  answer: string;
  lens: string;
  itemId: string;
  itemTitle: string;
  trackTitle: string | null;
  lapses: number;
  leechAt: string;
}
export interface RecallResponse {
  due: DueRecallCard[];
  leeches: LeechCard[];
  status: {
    total: number;
    due: number;
    suspended: number;
    leeches: number;
    nextDueAt: string | null;
    retention: number | null;
    retained: number;
    trueRetention: number | null;
    reviews30: number;
    dailyCap: number;
    reviewedToday: number;
    leftToday: number;
    desiredRetention: number;
    tracks: TrackRetention[];
    weakest: Array<{ id: string; itemTitle: string; trackTitle: string | null; retention: number; lapses: number }>;
  };
}
export interface MissedCardContext {
  cardId: string;
  itemId: string;
  itemTitle: string;
  url: string | null;
  takeaway: string | null;
  related: { id: string; title: string; text: string } | null;
}
export interface RecallRateResult {
  id: string;
  itemId: string;
  dueAt: string;
  intervalDays: number;
  lapsed: boolean;
  leech: boolean;
  missed: MissedCardContext | null;
}
export interface RecallReveal {
  id: string;
  answer: string;
  intervals: Record<RecallRating, number>;
}

// ---------- Chat with photos (POST /api/chat) ----------
/** Image types the server accepts (checked from the bytes server-side). */
export const CHAT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ChatImageType = (typeof CHAT_IMAGE_TYPES)[number];
/** Most images per message, and the most bytes per image, the server takes. */
export const MAX_CHAT_IMAGES = 4;
export const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;
/** One attached image: base64 (no data: prefix). */
export interface ChatImagePayload {
  data: string;
  mediaType: ChatImageType;
}
/** POST /api/chat body. `text` may be empty when images are attached; images are never stored. */
export interface ChatRequest {
  text: string;
  images?: ChatImagePayload[];
}
/** POST /api/chat response: see `ChatStart` (a turn id, or an instant reply). */
export type ChatResponse = ChatStart;

// ---------- Learned routines + picture of you (server: core/services/routines.ts, user-model.ts) ----------
export interface RoutineStep {
  text: string;
  /** Tool the step usually uses (a hint; routines grant no permissions). */
  tool?: string;
  argsHint?: string;
}
export type RoutineStatus = "proposed" | "active" | "archived";
export interface Routine {
  id: string;
  name: string;
  whenToUse: string;
  triggers: string[];
  steps: RoutineStep[];
  status: RoutineStatus;
  /** detected = repeated in your chats · asked = you said "remember how to do this" · chat = saved in chat · dashboard · task = saved by a background task */
  origin: "detected" | "asked" | "chat" | "dashboard" | "task";
  signature: string | null;
  quote: string | null;
  sourceMessageIds: number[];
  sourceTraceIds: string[];
  timesUsed: number;
  lastUsedAt: string | null;
  /** rejected (a proposal you turned down) | user */
  archivedReason: string | null;
  confirmedAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Saved by a background task (origin "task"). */
  agentTaskId?: string | null;
  fromUntrusted?: boolean;
}

/** GET /api/memory/saved-by-tasks: what background tasks saved on their own, still in use. */
export interface SavedByTasksResponse {
  memories: Memory[];
  routines: Routine[];
  notes: Note[];
  /** Task id → title. */
  tasks: Record<string, string>;
}
export interface RoutinesResponse {
  proposed: Routine[];
  active: Routine[];
  archived: Routine[];
}
/** One piece of evidence behind a hypothesis: computed numbers (metric) or your own words (quote). */
export interface InsightEvidence {
  id: string;
  kind: "metric" | "quote";
  text: string;
  messageId?: number;
}
export type Hypothesis = Memory & { evidenceItems: InsightEvidence[] | null; inManual: boolean };
export interface PictureResponse {
  proposed: Hypothesis[];
  confirmed: Hypothesis[];
  past: Hypothesis[];
}
// ---------- Connected apps (Steward as an MCP client; server: apps-http.ts / mcp-client.ts) ----------
export type McpAuthKind = "none" | "bearer" | "header" | "oauth";
/**
 * auto = the trust check decides per call (reads run; changes run only when you asked and
 * "Run changes I ask for without asking" is on); allow = always runs; ask = always asks you; off = hidden.
 */
export type McpToolPolicy = "auto" | "allow" | "ask" | "off";
export interface McpToolView {
  name: string;
  /** What the chat agent calls it: mcp__<app>__<tool>. */
  agentName: string;
  title: string | null;
  description: string;
  policy: McpToolPolicy;
  /** The server's own annotation. */
  hint: "read_only" | "destructive" | "none";
  /** direct = loaded as its own tool in chat; search = reachable via app_tools_search/app_call; off = not reachable. */
  reach: "direct" | "search" | "off";
}
export interface McpConnectionView {
  id: string;
  name: string;
  slug: string;
  url: string;
  authKind: McpAuthKind;
  authHeader: string | null;
  /** The secret itself is never sent to the browser. */
  hasSecret: boolean;
  /** OAuth sign-in (authKind "oauth"): tokens stay on the server. */
  oauth: { signedIn: boolean; signedInAt: string | null; clientId: string | null; scope: string | null } | null;
  enabled: boolean;
  allowWrites: boolean;
  allowLocalNetwork: boolean;
  status: "untested" | "ok" | "error";
  lastError: string | null;
  toolsRefreshedAt: string | null;
  server: { name: string | null; version: string | null } | null;
  tools: McpToolView[];
  counts: { total: number; direct: number; search: number; off: number };
  events: { supported: boolean; reason: string; subscriptions: string[]; webhookUrl: string | null };
  createdAt: string;
  updatedAt: string;
}
export interface McpConnectionsResponse {
  connections: McpConnectionView[];
  settings: { maxTools: number; maxToolsLocked: boolean; deferredTools: boolean; eventsReceiver: boolean; events: { subscribe: boolean; reason: string } };
  /** App tools the agent can reach across all connections (policy not off). */
  exposedTools: number;
  /** Reachable tools: loaded directly in chat vs only through app_tools_search/app_call. */
  reach: { reachable: number; direct: number; viaSearch: number };
}
export interface McpConnectionInput {
  name: string;
  url: string;
  authKind: McpAuthKind;
  authHeader?: string | null;
  secret?: string | null;
  allowWrites?: boolean;
  allowLocalNetwork?: boolean;
  /** OAuth: a hand-registered client (apps without automatic registration) and the scopes to ask for. */
  oauthClientId?: string | null;
  oauthClientSecret?: string | null;
  oauthScope?: string | null;
}
export type McpConnectionPatch = Partial<McpConnectionInput> & { enabled?: boolean; toolPolicies?: Record<string, McpToolPolicy> };

// ---------- People (light CRM) and meeting prep: /api/people, /api/meetings ----------
/** Meeting prep settings (merged into Settings): minutes before (0 = off, absent = 30) and the company web lookup (absent = on). */
export interface Settings {
  meetingPrepMinutes?: number;
  meetingPrepWeb?: boolean;
}

/** GET /api/people: one person with what the list shows. */
export interface Person {
  id: string;
  name: string;
  aliases: string[];
  relationship: string | null;
  notes: string | null;
  emails: string[];
  cadenceDays: number | null;
  birthdayMonth: number | null;
  birthdayDay: number | null;
  birthdayYear: number | null;
  lastContactAt: string | null;
  lastContactSource: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  openPromises: number;
  /** Days past the cadence (> 0 = overdue); null without a cadence. */
  overdueDays: number | null;
  nextBirthday: { date: string; inDays: number } | null;
}

/** GET /api/people/:id */
export interface PersonDetail {
  person: Person;
  promises: Array<{ id: string; title: string; kind: TaskKind; status: TaskStatus; dueAt: string | null }>;
  notes: Array<{ id: string; title: string; kind: string; createdAt: string }>;
}

/** POST /api/people, PATCH /api/people/:id (cadence: days or "weekly"/"every 2 weeks"; birthday: "March 4" / "1990-03-04"). */
export interface PersonInput {
  name?: string;
  relationship?: string | null;
  notes?: string | null;
  aliases?: string[];
  emails?: string[];
  cadence?: number | string | null;
  birthday?: string | null;
}

/** GET /api/meetings/upcoming: meetings with other people in the next 7 days. */
export interface UpcomingMeeting {
  id: string;
  summary: string | null;
  location: string | null;
  start: string;
  end: string;
  attendees: Array<{ name: string | null; email: string | null; responseStatus: string | null; internal: boolean; personId: string | null }>;
  /** The brief the observer prepared/sent, if any. */
  brief: { state: string; offeredAt: string | null; message: string | null } | null;
}
export interface UpcomingMeetings {
  prepMinutes: number;
  prepWeb: boolean;
  meetings: UpcomingMeeting[];
}

/** GET /api/meetings/:id/facts: what a brief is built from (code only, no model call). */
export interface MeetingFacts {
  id: string;
  summary: string | null;
  start: string;
  attendees: Array<{
    label: string;
    email: string | null;
    internal: boolean;
    personId: string | null;
    relationship: string | null;
    lastContactAt: string | null;
    promises: Array<{ id: string; title: string; kind: string; dueAt: string | null }>;
  }>;
  notes: Array<{ id: string; title: string; body: string; createdAt: string }>;
  mentions: Array<{ role: string; createdAt: string; snippet: string }>;
  companyDomains: string[];
  prepared: string | null;
}

// ---------- Chat sessions ("New chat"): GET/POST /api/chat/sessions, GET /api/messages?session= ----------
export interface ChatSession {
  /** 0 = the conversation before the first "New chat". */
  id: number;
  current: boolean;
  /** The user's first message in it (trimmed), or null when only Steward spoke. */
  title: string | null;
  messages: number;
  startedAt: string | null;
  lastAt: string | null;
}

// ---- Embedding and transcription model catalogs (server: apps/server/src/ai-models.ts, packages/brain/src/catalog) ----
export type KeyFrom = "own" | "connection" | "none";
export interface EmbeddingProviderInfo {
  id: string;
  label: string;
  privacy: string;
  needsKey: boolean;
  keyUrl?: string;
  defaultModel: string;
  needsBaseUrl?: boolean;
  defaultBaseUrl?: string;
  openModelList?: boolean;
  freeTier?: string;
}
export interface EmbeddingModelInfo {
  provider: string;
  id: string;
  label: string;
  pricePerMTokens: number;
  nativeDims: number;
  dims: number;
  dimsVia: "param" | "native" | "truncate";
  maxInputTokens: number;
  recommended?: boolean;
  legacy?: boolean;
  notes?: string;
}
export interface EmbeddingsCatalog {
  storeDims: number;
  providers: EmbeddingProviderInfo[];
  models: EmbeddingModelInfo[];
  current: {
    provider: string;
    setting: string;
    modelId?: string;
    model?: string;
    label?: string;
    dims?: number;
    pricePerMTokens?: number;
    keyFrom?: KeyFrom;
    ready: boolean;
    error?: string;
    progress?: { indexed: number; total: number; running: boolean; paused?: "budget"; error?: string };
  } | null;
}
export interface TranscriptionProviderInfo {
  id: string;
  label: string;
  privacy: string;
  needsKey: boolean;
  keyUrl?: string;
  defaultModel: string;
  needsBaseUrl?: boolean;
  openModelList?: boolean;
  freeTier?: string;
}
export interface TranscriptionModelInfo {
  provider: string;
  id: string;
  label: string;
  pricePerMinute: number;
  minBilledSeconds?: number;
  recommended?: boolean;
  deprecated?: string;
  notes?: string;
}
export interface VoiceCatalog {
  providers: TranscriptionProviderInfo[];
  models: TranscriptionModelInfo[];
  current: { provider: string; modelId?: string; label?: string; pricePerMinute?: number; keyFrom?: KeyFrom; ready: boolean; error?: string } | null;
}
// ---------- Model connections (nod-style): /api/models/* ----------
// Shared contract with the server (apps/server); keep the names identical on both sides.
export type Modality = "text" | "image";
/** USD per 1M tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}
export interface CatalogModel {
  /** Provider model id, e.g. "gemini-2.5-flash", "claude-opus-5-5", "openai/gpt-5". */
  id: string;
  name: string;
  input: Modality[];
  /** Supports thinking / effort. */
  reasoning: boolean;
  contextWindow: number | null;
  maxOutput: number | null;
  /** null = unknown (custom / local); 0s = free. */
  price: ModelPrice | null;
  free?: boolean;
  recommended?: "main" | "fast";
  /** Paid by the owner's ChatGPT plan: no per-token price. */
  plan?: boolean;
}
export interface FieldSpec {
  key: string;
  label: string;
  type: "secret" | "text" | "url" | "select";
  required: boolean;
  placeholder?: string;
  help?: string;
  /** "select": the only allowed values. "text": suggestions (any value may be typed). */
  options?: { value: string; label: string }[];
}
export interface ProviderEntry {
  id: string;
  label: string;
  group: "popular" | "more" | "local";
  blurb: string;
  keyUrl?: string;
  /** Regex source for key format detection. */
  keyPattern?: string;
  fields: FieldSpec[];
  /** true = models are listed from the account on connect/reload. */
  accountModels: boolean;
  recommended: { main: string; fast: string } | null;
  models: CatalogModel[];
  features: { caching: boolean; webSearch: boolean; vision: boolean };
  /** Connected by a sign-in flow instead of a key form ("chatgpt": Continue with ChatGPT). */
  signIn?: "chatgpt";
  /** Usage is paid by the owner's plan (no per-token prices). */
  planUsage?: boolean;
}
export type ConnectionStatus = "unchecked" | "checking" | "ok" | "error" | "needs_key" | "usage_limit" | "needs_signin";
/** ChatGPT plan connections (server: ChatGptPlanView). */
export interface ChatGptPlanView {
  signedIn: boolean;
  email?: string;
  /** The grant allows plan usage (chatgpt.tokens.use.direct). */
  planUsage: boolean;
  /** Usage limit reached: plan requests are paused. */
  limited: boolean;
  /** Show the one-time welcome. */
  welcomePending: boolean;
}
export interface ModelConnection {
  id: string;
  provider: string;
  label: string;
  status: ConnectionStatus;
  /** The provider's own reason. */
  error?: string;
  checkedAt?: string;
  models: CatalogModel[];
  modelsSource: "account" | "catalog";
  /** Non-secret field values only; secrets are never returned. */
  fields: Record<string, string>;
  hasKey: boolean;
  lockedByEnv: boolean;
  plan?: ChatGptPlanView;
}
export interface ModelSelection {
  connectionId: string;
  model: string;
  fastModel: string;
}
export interface DecisionChoice {
  source: "auto" | "nace" | "model";
  connectionId?: string;
  model?: string;
  naceConfigured: boolean;
  /** e.g. "Nace Drex" | "Groq · llama-3.1-8b-instant" */
  active: string;
}
export interface ModelsView {
  connections: ModelConnection[];
  selection: ModelSelection | null;
  decisions: DecisionChoice;
}
/** fallback = a smaller model on the same connection that did answer. */
export interface CheckResult {
  ok: boolean;
  error?: string;
  fallback?: { model: string; name: string };
}
export type SelectResult = CheckResult & { selection: ModelSelection };
export interface KeyHint {
  matches: boolean;
  likelyProvider?: string;
}

export const modelsApi = {
  catalog: () => api.get<{ providers: ProviderEntry[] }>("/api/models/catalog"),
  view: () => api.get<ModelsView>("/api/models"),
  addConnection: (body: { provider: string; label?: string; fields: Record<string, string> }) => api.post<ModelConnection>("/api/models/connections", body),
  updateConnection: (id: string, body: { label?: string; fields?: Record<string, string> }) => api.patch<ModelConnection>(`/api/models/connections/${encodeURIComponent(id)}`, body),
  reload: (id: string) => api.post<ModelConnection>(`/api/models/connections/${encodeURIComponent(id)}/reload`),
  remove: (id: string) => api.del<{ ok: true; revoked?: boolean }>(`/api/models/connections/${encodeURIComponent(id)}`),
  select: (body: { connectionId: string; model: string; fastModel?: string }) => api.post<SelectResult>("/api/models/select", body),
  check: () => api.post<CheckResult>("/api/models/check"),
  keyHint: (body: { provider: string; apiKey: string }) => api.post<KeyHint>("/api/models/key-hint", body),
  decisions: (body: { source: DecisionChoice["source"]; connectionId?: string; model?: string }) => api.post<DecisionChoice>("/api/models/decisions", body),
  // Continue with ChatGPT: start → sign in → paste the callback address → finish.
  chatgptStart: (body: { newAccount?: boolean; consent?: boolean } = {}) => api.post<{ url: string }>("/api/models/chatgpt/start", body),
  chatgptFinish: (url: string) => api.post<ModelConnection>("/api/models/chatgpt/finish", { url }),
  chatgptSignOut: (connectionId: string) => api.post<{ connection: ModelConnection; revoked: boolean }>("/api/models/chatgpt/signout", { connectionId }),
  chatgptWelcomeSeen: () => api.post<{ ok: true }>("/api/models/chatgpt/welcome-seen"),
};

// ---------- Background tasks and schedules (contract: steward-tasks-contract.md) ----------
// Names follow the server (`AgentTask`, `AgentTaskStatus`, `TaskStep`, `Timing`, `NewScheduleInput`),
// except the server's `Schedule`: this file already uses that name for the day timetable, so it is
// `AgentSchedule` here (same shape).
export type AgentTaskStatus = "queued" | "working" | "waiting_approval" | "done" | "failed" | "stopped";
export interface TaskStep {
  label: string;
  status: "running" | "ok" | "error";
  ms?: number;
  at: string;
}
/** A background agent run: started from chat, by a schedule, or by hand. */
export interface AgentTask {
  id: string;
  title: string;
  goal: string;
  doneWhen: string | null;
  status: AgentTaskStatus;
  origin: "chat" | "schedule" | "manual";
  scheduleId: string | null;
  /** The owner's verbatim words that authorised it. */
  ownerQuote: string;
  sourceMessageId: number | null;
  /** Short live status ("Checking Hajiri attendance"). */
  nowLine: string | null;
  /** Capped to the last 50. */
  steps: TaskStep[];
  /** Final text posted to the owner (null when quiet / none). */
  result: string | null;
  /** The run ended with NO_REPLY (nothing to report). */
  quiet: boolean;
  error: string | null;
  costUsd: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
/** Mirrors core/planning/recurrence.ts (weekdays: 0 = Sunday … 6 = Saturday). */
export type RecurrenceRule =
  | { type: "daily"; interval: number }
  | { type: "weekly"; interval: number; weekdays: number[] }
  | { type: "monthly"; interval: number; monthDay: number }
  | { type: "monthly_last_day"; interval: number }
  | { type: "monthly_weekday"; interval: number; weekday: number; weekOfMonth: number };
/** `rule` is usually the JSON rule; the server may also send the compact string form ("weekly:MO,TH/2"). */
export type Timing =
  | { kind: "once"; at: string }
  | { kind: "recurring"; rule: RecurrenceRule | string; time: string };
export interface AgentSchedule {
  id: string;
  name: string;
  /** The work, as the agent should do it. */
  instruction: string;
  /** The owner's verbatim request (permissions). */
  ownerQuote: string;
  timing: Timing;
  tz: string;
  nextRunAt: string | null;
  active: boolean;
  tier: "main" | "fast";
  reportOnlyChanges: boolean;
  /** Last reported result (for "only tell me what changed"). */
  baseline: string | null;
  consecutiveFailures: number;
  pausedReason: string | null;
  lastRunAt: string | null;
  lastTaskId: string | null;
  estMonthlyUsd: number | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}
export type ScheduleListItem = AgentSchedule & { nextRuns: string[] };
export type ScheduleDetail = AgentSchedule & { runs: AgentTask[] };
/** Body of POST /api/schedules (server: `NewScheduleInput`). */
export interface NewScheduleInput {
  name: string;
  instruction: string;
  timing: Timing;
  tier?: "main" | "fast";
  reportOnlyChanges?: boolean;
}
/** SSE event `task` on /api/events. */
export interface TaskEvent {
  taskId: string;
  kind: "status" | "step" | "now" | "result";
  task?: AgentTask;
  step?: TaskStep;
  text?: string;
}

/**
 * Base path of the background-task routes. The contract says /api/tasks, which today also serves the
 * to-do list (GET /api/tasks?status=…); change it here if the server mounts them elsewhere.
 */
export const AGENT_TASKS_PATH = "/api/tasks";

async function tasksRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  // Dev-only fixtures (VITE_MOCK_TASKS=1 at build time, see lib/tasks-mock.ts). __MOCK_TASKS__ is a
  // compile-time constant, so a normal build drops this branch and the mock chunk.
  if (typeof __MOCK_TASKS__ !== "undefined" && __MOCK_TASKS__) {
    const { mockTasksRequest } = await import("./tasks-mock.ts");
    return mockTasksRequest<T>(method, path, body);
  }
  return request<T>(method, path, body);
}

const enc = encodeURIComponent;
export const tasksApi = {
  list: (status: "open" | "finished", limit = 50) => tasksRequest<{ tasks: AgentTask[] }>("GET", `${AGENT_TASKS_PATH}?status=${status}&limit=${limit}`),
  get: (id: string) => tasksRequest<AgentTask>("GET", `${AGENT_TASKS_PATH}/${enc(id)}`),
  stop: (id: string) => tasksRequest<AgentTask>("POST", `${AGENT_TASKS_PATH}/${enc(id)}/stop`, {}),
  schedules: () => tasksRequest<{ schedules: ScheduleListItem[] }>("GET", "/api/schedules"),
  schedule: (id: string) => tasksRequest<ScheduleDetail>("GET", `/api/schedules/${enc(id)}`),
  createSchedule: (body: NewScheduleInput) => tasksRequest<AgentSchedule>("POST", "/api/schedules", body),
  updateSchedule: (id: string, body: Partial<NewScheduleInput> & { active?: boolean }) => tasksRequest<AgentSchedule>("PATCH", `/api/schedules/${enc(id)}`, body),
  runSchedule: (id: string) => tasksRequest<AgentTask>("POST", `/api/schedules/${enc(id)}/run`, {}),
  archiveSchedule: (id: string) => tasksRequest<{ ok: true }>("POST", `/api/schedules/${enc(id)}/archive`, {}),
};
