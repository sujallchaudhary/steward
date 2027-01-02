/**
 * Steward data model. One user, one Postgres.
 *
 * Conventions:
 * - Status/kind columns are `text` with a TS enum (not pg enums) so values can evolve without
 *   painful enum migrations.
 * - All timestamps are timestamptz (UTC). "Local day" is computed with profile.timezone.
 * - Domain data is only ever changed through typed services/tools — never freeform LLM writes.
 */
import { type SQL, sql } from "drizzle-orm";
import {
  vector,
  bigint,
  bigserial,
  customType,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** Postgres full-text search vector (generated columns only). */
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });
/** A pgvector column without a fixed size (for embedding models that can't output EMBEDDING_DIMS). */
const anyVector = customType<{ data: number[]; driverData: string }>({
  dataType: () => "vector",
  toDriver: (v) => `[${v.join(",")}]`,
  fromDriver: (v) => (typeof v === "string" ? v.slice(1, -1).split(",").map(Number) : (v as unknown as number[])),
});

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();
const updatedAt = () =>
  ts("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

// ---------- Enums (TS-level) ----------
export const TASK_KINDS = ["task", "commitment", "follow_up"] as const;
export const TASK_STATUSES = ["inbox", "next", "scheduled", "waiting", "done", "dropped"] as const;
export const ENERGY_LEVELS = ["low", "medium", "high"] as const;
export const TASK_CONTEXTS = ["mac", "phone", "offline", "anywhere"] as const;
export const GOAL_STATUSES = ["active", "paused", "done", "dropped"] as const;
export const GOAL_HORIZONS = ["week", "quarter", "year", "someday"] as const;
export const MODE_KINDS = ["focus", "break", "off", "paused", "sleep"] as const;
export const MESSAGE_ROLES = ["user", "assistant"] as const;
export const NUDGE_RESPONSES = ["accepted", "snoozed", "dismissed", "ignored"] as const;
export const LEARNING_ITEM_TYPES = ["video", "article", "course", "book", "paper", "project", "podcast", "other"] as const;
/** suggested = proposed by Steward, awaiting approval · backlog = saved, not in the active queue · queued = active queue (WIP-limited) */
export const LEARNING_ITEM_STATUSES = ["suggested", "backlog", "queued", "in_progress", "done", "dropped", "rejected"] as const;
export type LearningItemStatus = (typeof LEARNING_ITEM_STATUSES)[number];
export type LearningItemType = (typeof LEARNING_ITEM_TYPES)[number];
export const ACTIVITY_SOURCES = ["mac", "ios", "calendar", "manual", "inferred"] as const;
export const ACTIVITY_INTENTS = ["planned", "unplanned", "intentional_break"] as const;
export const INSIGHT_STATUSES = ["proposed", "confirmed", "rejected", "expired"] as const;
/** What Steward remembers about the user (the `insights` table, loaded into every conversation once confirmed). */
export const MEMORY_KINDS = ["fact", "preference", "pattern", "person", "routine", "plan"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export const RETIRE_REASONS = ["superseded", "outdated", "wrong", "expired", "duplicate", "stale", "user"] as const;
export type RetireReason = (typeof RETIRE_REASONS)[number];
export const NOTE_KINDS = ["thought", "idea", "decision", "learning", "question", "reference"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export type TaskKind = (typeof TASK_KINDS)[number];
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type Energy = (typeof ENERGY_LEVELS)[number];
export type TaskContext = (typeof TASK_CONTEXTS)[number];
export type GoalStatus = (typeof GOAL_STATUSES)[number];
export type GoalHorizon = (typeof GOAL_HORIZONS)[number];
export type ModeKind = (typeof MODE_KINDS)[number];

export interface ProfileSettings {
  /** What to call the user (dashboard, greetings). Optional; set in Settings or by telling Steward. */
  displayName?: string;
  /** "HH:mm" local times */
  wakeTime: string;
  sleepTime: string;
  morningBriefTime: string;
  eveningCheckoutTime: string;
  quietHours: { start: string; end: string };
  /** Max unsolicited nudges per day. */
  nudgeBudget: number;
  /** 0 = Sunday, 1 = Monday */
  weekStartsOn: 0 | 1;
  /** Weekly review: day of week (0 = Sunday) and local time. */
  weeklyReviewDay: number;
  weeklyReviewTime: string;
  /** Proactive matter types the user has switched off ("fewer of these" → "none of these"). */
  mutedNudgeTypes: string[];
  /** Weekly discovery digest: day of week (0 = Sunday) and local time. */
  digestDay: number;
  digestTime: string;
  /** Explicit rhythm overrides for the timetable; absent or null = learn from activity/calendar data. */
  lunchStart?: string | null;
  lunchMinutes?: number | null;
  workEndTime?: string | null;
  /** Spaced recall: max cards to review per local day, and the recall probability FSRS aims for (0.80-0.97). */
  recallDailyCap: number;
  recallRetention: number;
  // --- Reflective heartbeat (brain/src/heartbeat.ts) ---
  /** Gated reflective check-ins: a cheap model looks at what changed and the watch list a few times a day. */
  /** Absent = on (see HEARTBEAT_DEFAULTS; kept out of DEFAULT_SETTINGS so the column default doesn't change). */
  reflectiveCheckins?: boolean;
  /** At most this many check-ins per local day (1-6). Absent = 6. */
  maxBeatsPerDay?: number;
  // ---- Working hours + post-meeting buffer (habits/work-hours feature) ----
  /**
   * Per-weekday working hours ("HH:mm"), keyed MO..SU. A day with hours bounds work items
   * (priorities, due, queue) to them; null = no work that day; absent = wake time to the learned end of day.
   */
  workHours?: Partial<Record<WeekdayCode, { start: string; end: string } | null>> | null;
  /** Minutes kept free right after each calendar event (the margin after a meeting is at least 5). */
  postMeetingBufferMin: number;
  // ---- People and meeting prep (services/people.ts) ----
  /** Minutes before a meeting with other people to send a short brief; 0 = off. Absent = 30. */
  meetingPrepMinutes?: number;
  /** Add 2-3 web highlights about an attendee's company to the brief (only when Exa is connected). Absent = on. */
  meetingPrepWeb?: boolean;
  // ---- First-run setup (dashboard "Get started", apps/server/src/setup.ts) ----
  /** ISO time the user finished or dismissed Get started. Absent = not yet. */
  setupFinishedAt?: string | null;
}

/** Weekday codes, as in recurrence rules (planning/recurrence.ts): index = JS getDay() (0 = Sunday). */
export const WEEKDAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
export type WeekdayCode = (typeof WEEKDAY_CODES)[number];

export const DEFAULT_SETTINGS: ProfileSettings = {
  wakeTime: "07:30",
  sleepTime: "23:30",
  morningBriefTime: "08:00",
  eveningCheckoutTime: "21:30",
  quietHours: { start: "22:30", end: "08:00" },
  nudgeBudget: 3,
  weekStartsOn: 1,
  weeklyReviewDay: 0,
  weeklyReviewTime: "18:00",
  mutedNudgeTypes: [],
  digestDay: 6,
  digestTime: "10:00",
  recallDailyCap: 10,
  recallRetention: 0.9,
  postMeetingBufferMin: 10,
};

// ---------- Profile (single row, id = 1) ----------
export const profile = pgTable("profile", {
  id: integer("id").primaryKey().default(1),
  /** "Manual of Me" — human-readable, user-editable markdown. */
  manualMd: text("manual_md").notNull().default(""),
  timezone: text("timezone").notNull().default("UTC"),
  settings: jsonb("settings").$type<ProfileSettings>().notNull().default(DEFAULT_SETTINGS),
  onboardedAt: ts("onboarded_at"),
  updatedAt: updatedAt(),
});

// ---------- Goals ----------
export const goals = pgTable(
  "goals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    why: text("why"),
    area: text("area"),
    horizon: text("horizon", { enum: GOAL_HORIZONS }).notNull().default("quarter"),
    status: text("status", { enum: GOAL_STATUSES }).notNull().default("active"),
    weeklyTargetMin: integer("weekly_target_min"),
    targetDate: date("target_date"),
    lastTouchedAt: ts("last_touched_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("goals_status_idx").on(t.status)],
);

// ---------- Tasks / commitments / follow-ups ----------
export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    notes: text("notes"),
    goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
    kind: text("kind", { enum: TASK_KINDS }).notNull().default("task"),
    status: text("status", { enum: TASK_STATUSES }).notNull().default("inbox"),
    /** Hard deadline. */
    dueAt: ts("due_at"),
    /** Local date the user intends to do it. */
    scheduledFor: date("scheduled_for"),
    estMin: integer("est_min"),
    energy: text("energy", { enum: ENERGY_LEVELS }),
    context: text("context", { enum: TASK_CONTEXTS }),
    /** For commitments/follow-ups: who it involves. */
    person: text("person"),
    /** Simple recurrence: "daily" | "weekdays" | "weekly:MO,TH" | "monthly:15" */
    recurrence: text("recurrence"),
    priority: integer("priority").notNull().default(0), // -1 low, 0 normal, 1 high, 2 urgent
    snoozedUntil: ts("snoozed_until"),
    completedAt: ts("completed_at"),
    source: text("source").notNull().default("chat"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("tasks_status_idx").on(t.status), index("tasks_due_idx").on(t.dueAt)],
);

// ---------- Modes (focus/break/off/paused/sleep) ----------
export const modes = pgTable(
  "modes",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    kind: text("kind", { enum: MODE_KINDS }).notNull(),
    note: text("note"),
    /** What a focus session was for (time-per-goal attribution). */
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
    learningItemId: uuid("learning_item_id"),
    startedAt: ts("started_at").notNull().defaultNow(),
    /** Planned end; null = until explicitly ended. */
    until: ts("until"),
    endedAt: ts("ended_at"),
  },
  (t) => [index("modes_started_idx").on(t.startedAt)],
);

// ---------- Conversation log ----------
export const messages = pgTable(
  "messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    role: text("role", { enum: MESSAGE_ROLES }).notNull(),
    content: text("content").notNull(),
    /** chat = a turn of conversation; proactive = something Steward sent on its own (brief, nudge, review). */
    source: text("source", { enum: ["chat", "proactive"] }).notNull().default("chat"),
    telegramMessageId: integer("telegram_message_id"),
    createdAt: createdAt(),
    search: tsvector("search").generatedAlwaysAs((): SQL => sql`to_tsvector('english', ${messages.content})`),
  },
  (t) => [index("messages_created_idx").on(t.createdAt), index("messages_search_idx").using("gin", t.search)],
);

/**
 * Chat sessions ("New chat"). There is one message log shared by Telegram, WhatsApp and the
 * dashboard, so a session is a range of it: every message with id > after_message_id, up to the
 * next session's start. Only the current (latest) session is replayed to the model; older ones stay
 * readable and searchable. No row yet = one implicit session covering the whole log.
 */
export const chatSessions = pgTable("chat_sessions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  afterMessageId: bigint("after_message_id", { mode: "number" }).notNull(),
  /** dashboard | telegram | whatsapp | chat (the agent) */
  startedVia: text("started_via").notNull().default("dashboard"),
  startedAt: ts("started_at").notNull().defaultNow(),
});

/**
 * Summaries of the conversation, written in the background by the cheap model from user and
 * assistant chat text only (never tool output, web/feed content or proactive sends).
 * checkpoint = rolling summary of a stretch of messages · day = one per local day.
 */
export const SUMMARY_KINDS = ["checkpoint", "day"] as const;
export type SummaryKind = (typeof SUMMARY_KINDS)[number];
export const conversationSummaries = pgTable(
  "conversation_summaries",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    kind: text("kind", { enum: SUMMARY_KINDS }).notNull(),
    fromMessageId: bigint("from_message_id", { mode: "number" }).notNull(),
    toMessageId: bigint("to_message_id", { mode: "number" }).notNull(),
    /** Local date, for kind = day. */
    day: date("day"),
    content: text("content").notNull(),
    createdAt: createdAt(),
    search: tsvector("search").generatedAlwaysAs((): SQL => sql`to_tsvector('english', ${conversationSummaries.content})`),
  },
  (t) => [
    index("conversation_summaries_kind_to_idx").on(t.kind, t.toMessageId),
    uniqueIndex("conversation_summaries_day_uq").on(t.day),
    index("conversation_summaries_search_idx").using("gin", t.search),
  ],
);

// ---------- Day plans (each replan = new version) ----------
/** A day's timetable as stored with the plan (minutes are local minutes of the day). */
export interface StoredSchedule {
  blocks: Array<{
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
    /** Pinned by the user to this time (schedule_pins): never moved by a reshuffle. */
    pinned?: boolean;
    pinId?: string;
    /** Why it's here (scheduler's dominant reasons), e.g. "peak energy · due 17:00 · 2 h slack", "pinned by you". */
    why?: string;
  }>;
  unscheduled: Array<{ key: string; title: string; minutes: number; reason: string }>;
  /** Habits that didn't fit today (soft: skipped quietly, never a failure). */
  skipped?: Array<{ key: string; title: string; habitId?: string; reason: string }>;
  /** Things the user should know, e.g. a pin that overlaps a calendar event. */
  warnings?: string[];
  freeMinutes: number;
  plannedMinutes: number;
  /** How long the user's tasks take relative to estimates, learned from focus sessions. */
  pace: {
    multiplier: number;
    samples: number;
    /** Per-type multipliers (type of work, goal, energy, kind) that today's items were planned with. */
    byType?: Array<{ key: string; label: string; multiplier: number; samples: number; items: number }>;
  };
  energy: { source: "learned" | "default"; bestHours: string };
  /** Lunch and end of the working day used for this timetable, and where they came from. */
  rhythm?: {
    lunch: { start: number; minutes: number; source: "override" | "calendar" | "activity" | "default" } | null;
    workEnd: { minute: number; source: "override" | "activity" | "default" };
    /** Today's working hours from Settings (minutes of the day); null = a day off from work. Absent = not set. */
    workHours?: { start: number; end: number } | null;
  };
  builtAt: string;
  /** Minute of the day the timetable starts from. */
  from: number;
}
export interface PlanPriority {
  taskId?: string;
  title: string;
  why?: string;
}
export const dayPlans = pgTable(
  "day_plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    date: date("date").notNull(),
    version: integer("version").notNull().default(1),
    priorities: jsonb("priorities").$type<PlanPriority[]>().notNull().default([]),
    queue: jsonb("queue").$type<PlanPriority[]>().notNull().default([]),
    rationale: text("rationale"),
    /** The timetable built for this plan version (services/schedule.ts); null until scheduled. */
    schedule: jsonb("schedule").$type<StoredSchedule>(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("day_plans_date_version_uq").on(t.date, t.version)],
);

/**
 * Blocks the user pinned to a time on a local day ("gym at 6", "keep 4–5pm free"). Keyed by date,
 * not plan version, so they survive replans and (auto-)reshuffles. Unpinning sets removed_at.
 */
export const schedulePins = pgTable(
  "schedule_pins",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    date: date("date").notNull(),
    title: text("title").notNull(),
    /** Local minute of the day. */
    startMin: integer("start_min").notNull(),
    minutes: integer("minutes").notNull(),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    learningItemId: uuid("learning_item_id").references(() => learningItems.id, { onDelete: "set null" }),
    /** A protected empty block: nothing gets scheduled in it. */
    keepFree: boolean("keep_free").notNull().default(false),
    removedAt: ts("removed_at"),
    createdAt: createdAt(),
  },
  (t) => [index("schedule_pins_date_idx").on(t.date)],
);

/**
 * The tentative week (services/outlook.ts): one row per later local day (today stays the committed
 * plan). Blocks have the stored timetable's shape (incl. `why`). Never written to the calendar.
 * `input_hash` covers everything it was built from, so reading it is cheap until something changes.
 */
export const scheduleOutlook = pgTable("schedule_outlook", {
  date: date("date").primaryKey(),
  blocks: jsonb("blocks").$type<StoredSchedule["blocks"]>().notNull().default([]),
  /** Work that can't make its deadline by this day, or (last day) doesn't fit this week at all. */
  unscheduled: jsonb("unscheduled").$type<Array<{ key: string; title: string; minutes: number; reason: string; taskId?: string }>>().notNull().default([]),
  freeMinutes: integer("free_minutes").notNull().default(0),
  plannedMinutes: integer("planned_minutes").notNull().default(0),
  inputHash: text("input_hash").notNull(),
  computedAt: ts("computed_at").notNull().defaultNow(),
});
// ---------- Habits (soft recurring items the scheduler fits around everything else) ----------
/**
 * A habit ("run 30–45 min around 07:00 on weekdays"). On a matching day it's a soft item in the
 * timetable: near its ideal time, inside its window, shrinking toward min_min, skipped quietly if it
 * doesn't fit. No streaks. Never deleted: archived_at hides it.
 */
export const habits = pgTable(
  "habits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    /** Which days, in the recurrence vocabulary: "daily" | "weekdays" | "weekly:MO,WE,FR". */
    days: text("days").notNull().default("daily"),
    /** "HH:mm" local; optional. */
    idealTime: text("ideal_time"),
    /** "HH:mm" local window; null = from wake time / until bedtime. */
    windowStart: text("window_start"),
    windowEnd: text("window_end"),
    minMin: integer("min_min").notNull().default(30),
    maxMin: integer("max_min").notNull().default(30),
    energy: text("energy", { enum: ENERGY_LEVELS }).notNull().default("medium"),
    /** Paused habits stay listed but aren't scheduled. */
    active: boolean("active").notNull().default(true),
    /**
     * "Already did it" / "skip it today": the local date it's off the timetable, and why. Only the
     * latest day is kept (no history, no streaks); any other day the habit is scheduled as usual.
     */
    clearedOn: date("cleared_on"),
    clearedAs: text("cleared_as", { enum: ["done", "skipped"] }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: ts("archived_at"),
  },
  (t) => [index("habits_archived_idx").on(t.archivedAt)],
);

// ---------- Reminders (fire at an exact minute, with a run ledger) ----------
/** message = send the text as is · prompt = at fire time, Steward answers the stored instruction. */
export const REMINDER_KINDS = ["message", "prompt"] as const;
/**
 * pending = waiting to fire · sent = claimed for dispatch (delivered once delivered_at is set; a
 * claim without delivered_at is an unknown outcome and is never re-sent automatically) · done =
 * handled (button, snooze, or a prompt with nothing to report) · cancelled · missed = too late to
 * send, or the send failed.
 */
export const REMINDER_STATUSES = ["pending", "sent", "done", "cancelled", "missed"] as const;
export type ReminderKind = (typeof REMINDER_KINDS)[number];
export type ReminderStatus = (typeof REMINDER_STATUSES)[number];
export const reminders = pgTable(
  "reminders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    text: text("text").notNull(),
    fireAt: ts("fire_at").notNull(),
    /** Same grammar as tasks ("daily", "weekdays", "weekly:MO,TH", "monthly:15"). Each occurrence is its own row. */
    recurrence: text("recurrence"),
    /** Occurrences of one recurring reminder (and snoozed copies) share the first row's id. */
    seriesId: uuid("series_id"),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    kind: text("kind", { enum: REMINDER_KINDS }).notNull().default("message"),
    status: text("status", { enum: REMINDER_STATUSES }).notNull().default("pending"),
    // Run ledger
    claimedAt: ts("claimed_at"),
    deliveredAt: ts("delivered_at"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => [index("reminders_status_fire_idx").on(t.status, t.fireAt), index("reminders_series_idx").on(t.seriesId)],
);

// ---------- Check-ins (morning / evening) ----------
export const checkIns = pgTable("check_ins", {
  id: uuid("id").primaryKey().defaultRandom(),
  date: date("date").notNull(),
  kind: text("kind", { enum: ["morning", "evening"] }).notNull(),
  energy: integer("energy"),
  mood: integer("mood"),
  text: text("text"),
  parsed: jsonb("parsed").$type<Record<string, unknown>>(),
  createdAt: createdAt(),
});

// ---------- Matters (proactive engine; pattern from nod's proactivity engine) ----------
export const MATTER_STATES = ["open", "offered", "snoozed", "resolved", "dismissed"] as const;
export type MatterState = (typeof MATTER_STATES)[number];
export const MATTER_IMPACTS = ["low", "medium", "high"] as const;
export type MatterImpact = (typeof MATTER_IMPACTS)[number];

/**
 * One row per real-world matter ("promise to Priya due Thu", "waiting on landlord for 4 days").
 * The model judges usefulness and prepares the work; code decides if/when to interrupt.
 * A matter re-notifies only when its evidence fingerprint changes materially.
 */
export const matters = pgTable(
  "matters",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Stable identity, e.g. "commitment_due:<taskId>". */
    key: text("key").notNull(),
    type: text("type").notNull(),
    state: text("state", { enum: MATTER_STATES }).notNull().default("open"),
    impact: text("impact", { enum: MATTER_IMPACTS }).notNull().default("medium"),
    deadline: ts("deadline"),
    /** Hash of the evidence the last assessment saw. */
    evidenceHash: text("evidence_hash").notNull(),
    /** Short human summary (shown in nudges). */
    summary: text("summary").notNull(),
    /** The prepared work: draft message, checklist, plan. */
    prepared: text("prepared"),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    nextCheck: ts("next_check"),
    snoozedUntil: ts("snoozed_until"),
    offeredAt: ts("offered_at"),
    feedback: text("feedback", { enum: ["useful", "not_useful"] }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("matters_key_uq").on(t.key), index("matters_next_check_idx").on(t.nextCheck)],
);

// ---------- Nudges (delivery log: every proactive message actually sent) ----------
export const nudges = pgTable(
  "nudges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matterId: uuid("matter_id").references(() => matters.id, { onDelete: "set null" }),
    type: text("type").notNull(),
    /** One record per "matter" (e.g. "commitment_due:<taskId>"): re-nudge only on material change. */
    matterKey: text("matter_key"),
    trigger: jsonb("trigger").$type<Record<string, unknown>>(),
    message: text("message").notNull(),
    sentAt: ts("sent_at").notNull().defaultNow(),
    telegramMessageId: integer("telegram_message_id"),
    response: text("response", { enum: NUDGE_RESPONSES }),
    respondedAt: ts("responded_at"),
  },
  (t) => [index("nudges_sent_idx").on(t.sentAt), index("nudges_matter_idx").on(t.matterKey)],
);

// ---------- Reflective heartbeat (brain/src/heartbeat.ts) ----------
/** silent = looked, nothing worth saying · finding = became a `heartbeat` matter · skipped = gate passed but no allowance · error. */
export const HEARTBEAT_OUTCOMES = ["silent", "finding", "skipped", "error"] as const;
export type HeartbeatOutcome = (typeof HEARTBEAT_OUTCOMES)[number];
/** One row per beat that got past the cheap gate. `finished_at` null = still running. */
export const heartbeats = pgTable(
  "heartbeats",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    startedAt: ts("started_at").notNull(),
    finishedAt: ts("finished_at"),
    /** Hash of the cheap change signals (messages, tasks, calendar, plan, ended blocks, watch list, day). */
    fingerprint: text("fingerprint").notNull(),
    outcome: text("outcome", { enum: HEARTBEAT_OUTCOMES }),
    costUsd: real("cost_usd").notNull().default(0),
    /** The finding's message, or why it was skipped / failed. */
    summary: text("summary"),
    matterId: uuid("matter_id").references(() => matters.id, { onDelete: "set null" }),
  },
  (t) => [index("heartbeats_started_idx").on(t.startedAt)],
);

/** The user's standing instructions for the heartbeat ("nudge me if I haven't exercised by 6pm"). Never deleted: archived. */
export const watchItems = pgTable(
  "watch_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    text: text("text").notNull(),
    /** The user's own words it came from (verbatim), when added in chat. */
    quote: text("quote"),
    sourceMessageId: bigint("source_message_id", { mode: "number" }).references(() => messages.id, { onDelete: "set null" }),
    /** chat | dashboard */
    source: text("source").notNull().default("chat"),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
    archivedAt: ts("archived_at"),
  },
  (t) => [index("watch_items_active_idx").on(t.active)],
);

// ---------- Task completion history (incl. each occurrence of recurring tasks) ----------
export const taskCompletions = pgTable(
  "task_completions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
    completedAt: ts("completed_at").notNull(),
  },
  (t) => [index("task_completions_at_idx").on(t.completedAt)],
);

// ---------- Calendar (mirrored from Google, read-only) ----------
/**
 * One invitee of a calendar event, as Google reports it. The user's own entry keeps only
 * `self` and `responseStatus` (never their address); `internal` = same email domain as the user.
 */
export interface CalendarAttendee {
  email?: string;
  name?: string;
  self?: boolean;
  organizer?: boolean;
  internal?: boolean;
  /** needsAction | declined | tentative | accepted */
  responseStatus?: string;
}
export const calendarEvents = pgTable(
  "calendar_events",
  {
    /** `${calendarId}:${eventId}` (or the recurring-instance id). */
    id: text("id").primaryKey(),
    calendarId: text("calendar_id").notNull(),
    summary: text("summary"),
    location: text("location"),
    start: ts("start").notNull(),
    end: ts("end").notNull(),
    allDay: boolean("all_day").notNull().default(false),
    /** false when the event is marked "free"/transparent. */
    busy: boolean("busy").notNull().default(true),
    status: text("status").notNull().default("confirmed"),
    /** Invitees (people feature); null = unknown (synced before attendees were stored, or not from Google). */
    attendees: jsonb("attendees").$type<CalendarAttendee[]>(),
    updatedAt: updatedAt(),
  },
  (t) => [index("calendar_events_start_idx").on(t.start)],
);

// ---------- Second brain: notes, ideas, decisions ----------
export const notes = pgTable(
  "notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind", { enum: NOTE_KINDS }).notNull().default("thought"),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    /** For decisions: why it was made (the thing future-you will ask about). */
    rationale: text("rationale"),
    tags: text("tags").array().notNull().default([]),
    goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
    /** Task(s) spawned from this note link back via tasks.notes, this points at the primary one. */
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    source: text("source").notNull().default("chat"),
    /** Saved by a background task (agent_tasks.id; source "task"): listed under "Saved by tasks" on the Memory page. */
    agentTaskId: uuid("agent_task_id"),
    /** Its text overlaps app/web/tool output the task read (shown with a warning badge; not blocked). */
    fromUntrusted: boolean("from_untrusted").notNull().default(false),
    archived: boolean("archived").notNull().default(false),
    /** Why it was archived; a superseded decision points at the note that replaced it. */
    archivedReason: text("archived_reason"),
    supersededBy: uuid("superseded_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    search: tsvector("search").generatedAlwaysAs(
      (): SQL =>
        sql`setweight(to_tsvector('english', coalesce(${notes.title}, '')), 'A') || setweight(to_tsvector('english', coalesce(${notes.body}, '') || ' ' || coalesce(${notes.rationale}, '')), 'B')`,
    ),
  },
  (t) => [index("notes_search_idx").using("gin", t.search), index("notes_created_idx").on(t.createdAt)],
);

// ---------- Learning ----------
export interface RoadmapMilestone {
  title: string;
  done: boolean;
  notes?: string;
}
export const learningTracks = pgTable("learning_tracks", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  why: text("why"),
  goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
  status: text("status", { enum: ["active", "paused", "done", "dropped"] }).notNull().default("active"),
  roadmap: jsonb("roadmap").$type<RoadmapMilestone[]>().notNull().default([]),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const learningItems = pgTable(
  "learning_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    trackId: uuid("track_id").references(() => learningTracks.id, { onDelete: "set null" }),
    url: text("url"),
    title: text("title").notNull(),
    author: text("author"),
    siteName: text("site_name"),
    /** Page/video description from metadata: external, untrusted text. */
    description: text("description"),
    /** The user's own note when saving ("for the auth refactor"). */
    note: text("note"),
    type: text("type", { enum: LEARNING_ITEM_TYPES }).notNull().default("other"),
    estMin: integer("est_min"),
    status: text("status", { enum: LEARNING_ITEM_STATUSES }).notNull().default("queued"),
    source: text("source").notNull().default("chat"),
    takeaway: text("takeaway"),
    rating: integer("rating"),
    /** Why it was suggested (recommendations only). */
    reason: text("reason"),
    /** 0-based index into the track's roadmap this item serves (defaults to the current milestone). */
    milestoneIndex: integer("milestone_index"),
    /** Set when a session starts: a concrete goal tied to the milestone, and 2 questions to check it. */
    sessionGoal: text("session_goal"),
    checkQuestions: jsonb("check_questions").$type<string[]>().notNull().default([]),
    /** Optional question for the item's recall card (usually the first check question). */
    recallQuestion: text("recall_question"),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("learning_items_status_idx").on(t.status), uniqueIndex("learning_items_url_uq").on(t.url)],
);

// ---------- Spaced recall (FSRS flashcards: a "main" card per learning item with a takeaway, plus lens cards) ----------
/** The ts-fsrs card minus its dates (those live in `due_at` / `last_review_at` as real timestamps). */
export type RecallFsrsState = Record<string, number | string | boolean | null>;
export const recallCards = pgTable(
  "recall_cards",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    learningItemId: uuid("learning_item_id")
      .notNull()
      .references(() => learningItems.id, { onDelete: "cascade" }),
    /** "main" (from upsertRecallCard), a generated lens (cause, contrast, example, application) or a split part. */
    lens: text("lens").notNull().default("main"),
    prompt: text("prompt").notNull(),
    answer: text("answer").notNull(),
    fsrs: jsonb("fsrs").$type<RecallFsrsState>().notNull(),
    dueAt: ts("due_at").notNull(),
    lastReviewAt: ts("last_review_at"),
    /** 1 Again · 2 Hard · 3 Good · 4 Easy. */
    lastRating: integer("last_rating"),
    suspendedAt: ts("suspended_at"),
    /** Set (with suspended_at) when the card lapsed too often: waits for Rewrite / Split / Drop. */
    leechAt: ts("leech_at"),
    /** Permanently retired (dropped leech, split original, lens no longer generated). */
    droppedAt: ts("dropped_at"),
    /** Main card only: when lens cards were last generated for the current takeaway (null = pending). */
    lensesAt: ts("lenses_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("recall_cards_item_idx").on(t.learningItemId),
    uniqueIndex("recall_cards_item_lens_uq").on(t.learningItemId, t.lens),
    index("recall_cards_due_idx").on(t.dueAt),
  ],
);

/** One row per review, for true retention (share not "again") and the daily review cap. */
export const recallReviews = pgTable(
  "recall_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    cardId: uuid("card_id")
      .notNull()
      .references(() => recallCards.id, { onDelete: "cascade" }),
    /** 1 Again · 2 Hard · 3 Good · 4 Easy. */
    rating: integer("rating").notNull(),
    /** FSRS recall probability just before the review (null for a card's first review). */
    retrievability: real("retrievability"),
    reviewedAt: ts("reviewed_at").notNull(),
  },
  (t) => [index("recall_reviews_at_idx").on(t.reviewedAt), index("recall_reviews_card_idx").on(t.cardId)],
);

// ---------- Discovery (feeds → weekly digest) ----------
export const feeds = pgTable("feeds", {
  id: uuid("id").primaryKey().defaultRandom(),
  url: text("url").notNull().unique(),
  title: text("title").notNull(),
  /** Optional: items from this feed are judged against this track. */
  trackId: uuid("track_id").references(() => learningTracks.id, { onDelete: "set null" }),
  enabled: boolean("enabled").notNull().default(true),
  lastFetchedAt: ts("last_fetched_at"),
  lastError: text("last_error"),
  createdAt: createdAt(),
});

export const feedItems = pgTable(
  "feed_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    feedId: uuid("feed_id")
      .notNull()
      .references(() => feeds.id, { onDelete: "cascade" }),
    url: text("url").notNull().unique(),
    title: text("title").notNull(),
    /** Feed-provided summary: external, untrusted text. */
    summary: text("summary"),
    publishedAt: ts("published_at"),
    status: text("status", { enum: ["new", "picked", "passed"] }).notNull().default("new"),
    createdAt: createdAt(),
  },
  (t) => [index("feed_items_created_idx").on(t.createdAt)],
);

// ---------- Activity ----------
export const activityBlocks = pgTable(
  "activity_blocks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Idempotency key from the sender (device + slot + app/domain): re-sent slots update in place. */
    extKey: text("ext_key"),
    start: ts("start").notNull(),
    end: ts("end").notNull(),
    /** Active seconds within [start, end) (a 15-min slot can hold several apps). */
    seconds: integer("seconds").notNull().default(0),
    source: text("source", { enum: ACTIVITY_SOURCES }).notNull(),
    device: text("device"),
    app: text("app"),
    domain: text("domain"),
    titleRedacted: text("title_redacted"),
    category: text("category"),
    intent: text("intent", { enum: ACTIVITY_INTENTS }),
    goalId: uuid("goal_id").references(() => goals.id, { onDelete: "set null" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    learningItemId: uuid("learning_item_id").references(() => learningItems.id, { onDelete: "set null" }),
    confidence: real("confidence"),
    createdAt: createdAt(),
  },
  (t) => [index("activity_start_idx").on(t.start), uniqueIndex("activity_ext_key_uq").on(t.extKey)],
);

// ---------- Devices (Mac agent, iPhone Shortcuts) ----------
/** mac = Mac agent, ios = iPhone Shortcuts, mcp = an MCP client (Claude Code / Desktop). */
export const DEVICE_KINDS = ["mac", "ios", "mcp"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];
export interface DeviceHealth {
  /** Per data source: ok | stale | error | missing, with a human hint. */
  sources?: Record<string, { status: "ok" | "stale" | "error" | "missing"; detail?: string; lastEventAt?: string | null }>;
  agentVersion?: string;
}
export const devices = pgTable("devices", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  kind: text("kind", { enum: DEVICE_KINDS }).notNull(),
  tokenHash: text("token_hash").notNull(),
  /** MCP tokens: "read" (look only) or "full" (can also change things). */
  scope: text("scope", { enum: ["read", "full"] }).notNull().default("full"),
  lastSeenAt: ts("last_seen_at"),
  health: jsonb("health").$type<DeviceHealth>().notNull().default({}),
  revokedAt: ts("revoked_at"),
  createdAt: createdAt(),
});

/** Raw signals from iPhone Shortcuts (wake, focus, app open/close). Hints, not ground truth. */
export const DEVICE_EVENT_TYPES = ["wake", "sleep", "focus_on", "focus_off", "app_open", "app_close"] as const;
export type DeviceEventType = (typeof DEVICE_EVENT_TYPES)[number];
export const deviceEvents = pgTable(
  "device_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    deviceId: uuid("device_id").references(() => devices.id, { onDelete: "cascade" }),
    type: text("type", { enum: DEVICE_EVENT_TYPES }).notNull(),
    app: text("app"),
    focus: text("focus"),
    at: ts("at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("device_events_at_idx").on(t.at)],
);

export const categoryRules = pgTable("category_rules", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Matches against "app" or "domain" (case-insensitive regex). */
  field: text("field", { enum: ["app", "domain", "title"] }).notNull(),
  pattern: text("pattern").notNull(),
  category: text("category").notNull(),
  origin: text("origin", { enum: ["seed", "user_correction", "llm"] }).notNull().default("seed"),
  createdAt: createdAt(),
});

// ---------- Reviews & insights ----------
export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    period: text("period", { enum: ["day", "week", "month"] }).notNull(),
    periodStart: date("period_start").notNull(),
    metrics: jsonb("metrics").$type<Record<string, unknown>>().notNull().default({}),
    contentMd: text("content_md").notNull().default(""),
    proposals: jsonb("proposals").$type<unknown[]>().notNull().default([]),
    accepted: boolean("accepted"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("reviews_period_uq").on(t.period, t.periodStart)],
);

/** Next week's priorities, proposed by the weekly review and accepted (or edited) by the user. */
export interface WeeklyPriority {
  title: string;
  why?: string;
  goalId?: string;
}
export const weeklyPlans = pgTable("weekly_plans", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Local date of the first day of the week. */
  weekStart: date("week_start").notNull().unique(),
  priorities: jsonb("priorities").$type<WeeklyPriority[]>().notNull().default([]),
  accepted: boolean("accepted").notNull().default(false),
  reviewId: uuid("review_id").references(() => reviews.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Durable facts about the user, bi-temporal (valid_from / valid_to). */
export const insights = pgTable("insights", {
  id: uuid("id").primaryKey().defaultRandom(),
  text: text("text").notNull(),
  kind: text("kind", { enum: MEMORY_KINDS }).notNull().default("fact"),
  status: text("status", { enum: INSIGHT_STATUSES }).notNull().default("proposed"),
  /** stated (the user said it), reflection (noticed in past messages), weekly_review, dashboard. */
  source: text("source").notNull().default("chat"),
  /** The user's own words this memory is based on (verbatim). */
  quote: text("quote"),
  sourceMessageIds: integer("source_message_ids").array().notNull().default([]),
  /** How many times it was stated or noticed (repeats add evidence instead of duplicating). */
  evidenceCount: integer("evidence_count").notNull().default(1),
  /** Corrections never delete: the old memory is retired and points at its replacement. */
  supersededBy: uuid("superseded_by"),
  /** A proposed correction: the memory it will retire once the user confirms it. */
  replacesId: uuid("replaces_id"),
  retiredReason: text("retired_reason", { enum: RETIRE_REASONS }),
  /** Plans and temporary facts stop being loaded after this. */
  expiresAt: ts("expires_at"),
  /** The data behind a proposed pattern ("drift peaks 14:00-16:00 on 4 of 5 weekdays"). */
  evidence: text("evidence"),
  /** Picture of you (brain/src/user-model.ts): the code-computed evidence a hypothesis cites (never model text). */
  evidenceItems: jsonb("evidence_items").$type<InsightEvidence[]>(),
  /** Saved by a background task (agent_tasks.id; source "task"): confirmed without a quote, listed under "Saved by tasks". */
  agentTaskId: uuid("agent_task_id"),
  /** Its text overlaps app/web/tool output the task read (shown with a warning badge; not blocked). */
  fromUntrusted: boolean("from_untrusted").notNull().default(false),
  reviewId: uuid("review_id"),
  validFrom: ts("valid_from").notNull().defaultNow(),
  validTo: ts("valid_to"),
  createdAt: createdAt(),
});

// ---------- Approvals (gate for actions outside Steward, e.g. writing to Google Calendar) ----------
export const APPROVAL_STATUSES = ["pending", "declined", "executing", "executed", "failed", "expired", "uncertain"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];
/**
 * Pattern from nod: the exact arguments are stored and shown; one approval runs once; anything left
 * "executing" after a restart becomes "uncertain" and is never re-run automatically.
 */
export const approvals = pgTable(
  "approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").notNull(),
    summary: text("summary").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status", { enum: APPROVAL_STATUSES }).notNull().default("pending"),
    result: text("result"),
    telegramMessageId: integer("telegram_message_id"),
    expiresAt: ts("expires_at").notNull(),
    decidedAt: ts("decided_at"),
    executedAt: ts("executed_at"),
    createdAt: createdAt(),
  },
  (t) => [index("approvals_status_idx").on(t.status)],
);

// ---------- Semantic memory (pgvector) ----------
export const EMBEDDING_DIMS = 512;
/**
 * One vector per piece of memory, tagged with the model that made it (switching models is safe).
 * Exactly one of `embedding` / `embedding_any` is set; queries always filter by model, so sizes never mix.
 */
export const embeddings = pgTable(
  "embeddings",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    kind: text("kind", { enum: ["note", "learning", "message"] }).notNull(),
    refId: text("ref_id").notNull(),
    model: text("model").notNull(),
    contentHash: text("content_hash").notNull(),
    /** 512-dim vectors (every model that can output 512). Null when the model's vectors are another size. */
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMS }),
    /** Vectors of any other size (fixed-size models such as mistral-embed or bge-m3). */
    embeddingAny: anyVector("embedding_any"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("embeddings_ref_uq").on(t.kind, t.refId, t.model)],
);

// ---------- Integrations & auth ----------
/** Progress markers for background passes (e.g. the last message memory reflection has read). */
export const jobCursors = pgTable("job_cursors", {
  name: text("name").primaryKey(),
  cursor: bigint("cursor", { mode: "number" }).notNull().default(0),
  updatedAt: updatedAt(),
});

/**
 * WhatsApp linked-device session (Baileys auth state): credentials and Signal keys, one row per
 * key, each AES-GCM encrypted with APP_SECRET. Deleting the rows unlinks the device.
 */
export const whatsappAuth = pgTable("whatsapp_auth", {
  id: text("id").primaryKey(),
  dataEnc: text("data_enc").notNull(),
  updatedAt: updatedAt(),
});

export const integrations = pgTable("integrations", {
  provider: text("provider").primaryKey(),
  /** Encrypted JSON blob (AES-GCM with APP_SECRET). */
  credentialsEnc: text("credentials_enc"),
  syncCursor: text("sync_cursor"),
  lastSyncAt: ts("last_sync_at"),
  status: text("status").notNull().default("disconnected"),
  meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: updatedAt(),
});

// ---------- Guardrails: audit + spend ----------
/** Every tool call the agent makes: what it tried, with what input, and what happened. */
export const toolCalls = pgTable(
  "tool_calls",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    tool: text("tool").notNull(),
    input: jsonb("input").$type<unknown>().notNull(),
    ok: boolean("ok").notNull(),
    result: text("result").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("tool_calls_created_idx").on(t.createdAt)],
);

/** Token usage + estimated cost per LLM request, for the daily spend cap. */
export const llmUsage = pgTable(
  "llm_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    route: text("route").notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    costUsd: real("cost_usd").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index("llm_usage_created_idx").on(t.createdAt)],
);

export const loginTokens = pgTable("login_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  createdAt: createdAt(),
});

// ---------- Traces (one per agent turn: what happened, what it cost, how the user rated it) ----------
export const TRACE_CHANNELS = ["telegram", "whatsapp", "dashboard", "job"] as const;
export type TraceChannel = (typeof TRACE_CHANNELS)[number];
export const TRACE_FEEDBACK = ["up", "down"] as const;
export type TraceFeedback = (typeof TRACE_FEEDBACK)[number];
export interface TraceTool {
  name: string;
  ok: boolean;
  /** How long the call took (rows written before this field existed don't have it). */
  ms?: number;
}

export const traces = pgTable(
  "traces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    createdAt: createdAt(),
    channel: text("channel", { enum: TRACE_CHANNELS }).notNull().default("dashboard"),
    route: text("route").notNull(),
    model: text("model"),
    userMessageId: bigint("user_message_id", { mode: "number" }).references(() => messages.id, { onDelete: "set null" }),
    assistantMessageId: bigint("assistant_message_id", { mode: "number" }).references(() => messages.id, { onDelete: "set null" }),
    /** Tool names in call order, with whether each succeeded. */
    tools: jsonb("tools").$type<TraceTool[]>().notNull().default([]),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    costUsd: real("cost_usd").notNull().default(0),
    durationMs: integer("duration_ms").notNull().default(0),
    stopReason: text("stop_reason"),
    /** Ids of memories/notes retrieved into the prompt (filled by retrieval, when present). */
    retrieved: jsonb("retrieved").$type<string[]>().notNull().default([]),
    error: text("error"),
    feedback: text("feedback", { enum: TRACE_FEEDBACK }),
    feedbackNote: text("feedback_note"),
    feedbackAt: ts("feedback_at"),
  },
  (t) => [index("traces_created_idx").on(t.createdAt), index("traces_assistant_msg_idx").on(t.assistantMessageId)],
);

// ---------- Learned routines (approval-gated "skills"; core/services/routines.ts) ----------
/**
 * Picture of you: one piece of evidence behind a hypothesis. `text` is written by code from computed
 * numbers (kind metric) or is the user's own message verbatim (kind quote), never by the model.
 */
export interface InsightEvidence {
  id: string;
  kind: "metric" | "quote";
  text: string;
  messageId?: number;
}
export const ROUTINE_STATUSES = ["proposed", "active", "archived"] as const;
export type RoutineStatus = (typeof ROUTINE_STATUSES)[number];
/** detected = repeated tool sequence in traces · asked = the user said "remember how to do this" · chat = save_routine · dashboard · task = saved by a background task (active at once) */
export const ROUTINE_ORIGINS = ["detected", "asked", "chat", "dashboard", "task"] as const;
export type RoutineOrigin = (typeof ROUTINE_ORIGINS)[number];
export interface RoutineStep {
  text: string;
  /** Tool the step usually uses (a hint; routines never grant permissions). */
  tool?: string;
  argsHint?: string;
}
export const routines = pgTable(
  "routines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** When to use it, one line ("when I ask to send the monthly invoices"). */
    whenToUse: text("when_to_use").notNull().default(""),
    /** Short phrases the user uses for it. */
    triggers: text("triggers").array().notNull().default([]),
    steps: jsonb("steps").$type<RoutineStep[]>().notNull().default([]),
    status: text("status", { enum: ROUTINE_STATUSES }).notNull().default("proposed"),
    origin: text("origin", { enum: ROUTINE_ORIGINS }).notNull().default("detected"),
    /** Sorted distinct tool names it was learned from (dedupe: a rejected routine is never re-proposed). */
    signature: text("signature"),
    /** The user's own words behind it (verbatim). */
    quote: text("quote"),
    sourceMessageIds: integer("source_message_ids").array().notNull().default([]),
    sourceTraceIds: text("source_trace_ids").array().notNull().default([]),
    /** Saved by a background task (origin "task"): listed under "Saved by tasks" on the Memory page. */
    agentTaskId: uuid("agent_task_id"),
    /** Its steps overlap app/web/tool output the task read (warning badge; not blocked). */
    fromUntrusted: boolean("from_untrusted").notNull().default(false),
    timesUsed: integer("times_used").notNull().default(0),
    lastUsedAt: ts("last_used_at"),
    /** rejected (a proposal the user turned down) | user | replaced */
    archivedReason: text("archived_reason"),
    confirmedAt: ts("confirmed_at"),
    archivedAt: ts("archived_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("routines_status_idx").on(t.status)],
);

/** get_routine fetches, credited to times_used once the chat turn that fetched them completed (per traces). */
export const routineUses = pgTable(
  "routine_uses",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    routineId: uuid("routine_id")
      .notNull()
      .references(() => routines.id),
    fetchedAt: ts("fetched_at").notNull(),
    /** counted | dropped (no completed turn around it) */
    outcome: text("outcome"),
    traceId: uuid("trace_id"),
    settledAt: ts("settled_at"),
  },
  (t) => [index("routine_uses_open_idx").on(t.settledAt)],
);

// ---------- Connected apps (Steward as an MCP client; apps/server/src/mcp-client.ts) ----------
export const MCP_AUTH_KINDS = ["none", "bearer", "header", "oauth"] as const;
export type McpAuthKind = (typeof MCP_AUTH_KINDS)[number];
export const MCP_CONNECTION_STATUSES = ["untested", "ok", "error"] as const;
export type McpConnectionStatus = (typeof MCP_CONNECTION_STATUSES)[number];
/** One tool as discovered from the app's MCP server (`tools/list`), cached until the next refresh. */
export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}
/** An MCP Events subscription the user picked (extension io.modelcontextprotocol/events; not wired yet). */
export interface McpEventSubscription {
  name: string;
  /** Server-derived subscription id (`events/subscribe` result), used for dedupe. */
  id?: string;
  refreshBefore?: string | null;
}

/**
 * Another app's remote MCP server (Notion, Linear, GitHub, …). Read tools run directly; anything not
 * clearly read-only goes through the approval gate, and is only exposed when `allow_writes` is on.
 * The secret is AES-GCM encrypted with APP_SECRET by the server and never returned by the API.
 */
export const mcpConnections = pgTable(
  "mcp_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** Stable, sanitised name used in tool names (`mcp__<slug>__<tool>`). */
    slug: text("slug").notNull(),
    url: text("url").notNull(),
    transport: text("transport", { enum: ["http"] }).notNull().default("http"),
    authKind: text("auth_kind", { enum: MCP_AUTH_KINDS }).notNull().default("none"),
    /** Header name for authKind "header" (e.g. X-API-Key). */
    authHeader: text("auth_header"),
    /** Encrypted `{ secret }` (bearer token or header value). */
    secretEnc: text("secret_enc"),
    /**
     * OAuth sign-in (authKind "oauth"): encrypted state for the MCP SDK's OAuthClientProvider (client
     * registration, tokens, PKCE verifier, pending `state`). Never returned by the API.
     */
    oauthEnc: text("oauth_enc"),
    /** Non-secret OAuth facts for the dashboard: the client id in use, requested scope, when tokens were last saved. */
    oauthClientId: text("oauth_client_id"),
    oauthScope: text("oauth_scope"),
    oauthSignedInAt: ts("oauth_signed_in_at"),
    enabled: boolean("enabled").notNull().default(true),
    /** "Run changes I ask for without asking": on by default (nod-style); the trust check still has to clear each change. */
    allowWrites: boolean("allow_writes").notNull().default(true),
    /** The user accepted that this server lives on their own network (skips the public-address check). */
    allowLocalNetwork: boolean("allow_local_network").notNull().default(false),
    /** Denylist: tools the user switched off. */
    disabledTools: jsonb("disabled_tools").$type<string[]>().notNull().default([]),
    /** Allowlist: tools the user marked as read-only (run without approval even without the hint). */
    readTools: jsonb("read_tools").$type<string[]>().notNull().default([]),
    /**
     * Tool policies (core/services/apps.ts `toolPolicy`): `disabled_tools` = off, `read_tools` = always
     * allow, `ask_tools` = ask first; any other tool is "auto" (the trust check decides per call).
     */
    askTools: jsonb("ask_tools").$type<string[]>().notNull().default([]),
    toolsCache: jsonb("tools_cache").$type<McpToolInfo[]>().notNull().default([]),
    toolsRefreshedAt: ts("tools_refreshed_at"),
    serverInfo: jsonb("server_info").$type<{ name?: string; version?: string; instructions?: string } | null>(),
    lastStatus: text("last_status", { enum: MCP_CONNECTION_STATUSES }).notNull().default("untested"),
    lastError: text("last_error"),
    eventSubscriptions: jsonb("event_subscriptions").$type<McpEventSubscription[]>().notNull().default([]),
    /** Encrypted webhook signing secret (`whsec_…`) for MCP Events deliveries. */
    webhookSecretEnc: text("webhook_secret_enc"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("mcp_connections_slug_uq").on(t.slug)],
);

/** Delivered MCP Events, kept briefly: deduped by connection + subscription + event id. Payloads are untrusted. */
export const mcpEvents = pgTable(
  "mcp_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    connectionId: uuid("connection_id").notNull().references(() => mcpConnections.id, { onDelete: "cascade" }),
    subscriptionId: text("subscription_id").notNull(),
    eventId: text("event_id").notNull(),
    name: text("name").notNull(),
    data: jsonb("data").$type<unknown>(),
    occurredAt: ts("occurred_at"),
    receivedAt: ts("received_at").notNull(),
    /** Turned into an `app_event` matter. */
    processedAt: ts("processed_at"),
  },
  (t) => [uniqueIndex("mcp_events_dedupe_uq").on(t.connectionId, t.subscriptionId, t.eventId), index("mcp_events_pending_idx").on(t.processedAt)],
);

// ---------- People (light personal CRM: keeping in touch, meeting prep) ----------
/** Someone the user knows. Never deleted: archive sets archived_at. */
export const people = pgTable(
  "people",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** Other names the user uses for them ("Mom", "Priya S"); matched case-insensitively. */
    aliases: text("aliases").array().notNull().default([]),
    /** "sister", "manager at Acme", "college friend". */
    relationship: text("relationship"),
    notes: text("notes"),
    /** Lower-case addresses, matched against calendar attendees. */
    emails: text("emails").array().notNull().default([]),
    /** Keep in touch at least every N days; null = no cadence. */
    cadenceDays: integer("cadence_days"),
    birthdayMonth: integer("birthday_month"),
    birthdayDay: integer("birthday_day"),
    birthdayYear: integer("birthday_year"),
    lastContactAt: ts("last_contact_at"),
    /** chat | promise | calendar | dashboard | nudge */
    lastContactSource: text("last_contact_source"),
    /** chat | dashboard | tasks | memory */
    source: text("source").notNull().default("chat"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: ts("archived_at"),
  },
  (t) => [index("people_archived_idx").on(t.archivedAt)],
);

// ---------- Model connections (Connectors → Models; apps/server/src/model-connections.ts) ----------
/** `usage_limit` and `needs_signin`: ChatGPT plan connections (apps/server/src/chatgpt-plan.ts). No DB constraint, so no migration. */
export const MODEL_CONNECTION_STATUSES = ["unchecked", "checking", "ok", "error", "needs_key", "usage_limit", "needs_signin"] as const;
export type ModelConnectionStatus = (typeof MODEL_CONNECTION_STATUSES)[number];
/** A model as listed for a connection (the account list merged with catalog prices, or the catalog). */
export interface ModelCacheEntry {
  id: string;
  name: string;
  input: Array<"text" | "image">;
  reasoning: boolean;
  contextWindow: number | null;
  maxOutput: number | null;
  price: { input: number; output: number; cacheRead?: number; cacheWrite?: number } | null;
  free?: boolean;
  recommended?: "main" | "fast";
  plan?: boolean;
}

/**
 * One saved provider account (an API key, a server address…). Several may exist; the active
 * selection (main + fast model, same connection) lives in the `models` integration row. Fields,
 * secrets included, are encrypted with APP_SECRET by the server. Removal sets `removed_at`.
 */
export const modelConnections = pgTable(
  "model_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Catalog provider id (packages/brain/src/catalog/providers.ts). */
    provider: text("provider").notNull(),
    label: text("label").notNull(),
    /** Encrypted JSON of every field value (apiKey, baseUrl, region…). Never returned by the API. */
    fieldsEnc: text("fields_enc"),
    status: text("status", { enum: MODEL_CONNECTION_STATUSES }).notNull().default("unchecked"),
    /** The provider's own reason for the last failure, secrets redacted. */
    error: text("error"),
    checkedAt: ts("checked_at"),
    modelsCache: jsonb("models_cache").$type<ModelCacheEntry[]>().notNull().default([]),
    modelsSource: text("models_source", { enum: ["account", "catalog"] }).notNull().default("catalog"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    removedAt: ts("removed_at"),
  },
  (t) => [index("model_connections_removed_idx").on(t.removedAt)],
);

// ---------- Background tasks and schedules ----------
export const AGENT_TASK_STATUSES = ["queued", "working", "waiting_approval", "done", "failed", "stopped"] as const;
export type AgentTaskStatus = (typeof AGENT_TASK_STATUSES)[number];
/** Statuses a task can still leave (everything else is final). */
export const OPEN_AGENT_TASK_STATUSES = ["queued", "working", "waiting_approval"] as const satisfies readonly AgentTaskStatus[];
export const FINISHED_AGENT_TASK_STATUSES = ["done", "failed", "stopped"] as const satisfies readonly AgentTaskStatus[];
export const AGENT_TASK_ORIGINS = ["chat", "schedule", "manual"] as const;
export type AgentTaskOrigin = (typeof AGENT_TASK_ORIGINS)[number];
export const SCHEDULE_TIERS = ["main", "fast"] as const;
export type ScheduleTier = (typeof SCHEDULE_TIERS)[number];

/** One step of a background run, as shown live on the dashboard. */
export interface TaskStep {
  label: string;
  status: "running" | "ok" | "error";
  ms?: number;
  at: string;
}

/**
 * When a schedule runs. `once.at` is an ISO instant (local times are read in the owner's timezone
 * when the schedule is saved). `recurring` reuses the recurrence rules of tasks
 * (core/planning/recurrence.ts) at a local "HH:MM" in the schedule's timezone.
 */
export type Timing = { kind: "once"; at: string } | { kind: "recurring"; rule: RecurrenceRuleJson; time: string };
/** Same shape as `RecurrenceRule` in planning/recurrence.ts (kept here so the schema has no planning import). */
export type RecurrenceRuleJson =
  | { type: "daily"; interval: number }
  | { type: "weekly"; interval: number; weekdays: number[] }
  | { type: "monthly"; interval: number; monthDay: number }
  | { type: "monthly_last_day"; interval: number }
  | { type: "monthly_weekday"; interval: number; weekday: number; weekOfMonth: number };

/**
 * Recurring background work ("every weekday at 9, check my attendance and tell me what changed").
 * Never deleted: archived. The schedules-due job claims a due row by moving `next_run_at` forward
 * in one compare-and-set UPDATE before anything runs (services/schedules.ts).
 */
export const schedules = pgTable(
  "schedules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** The work, as the agent should do it. */
    instruction: text("instruction").notNull(),
    /** The owner's verbatim request: the run's permissions are bound to these words. */
    ownerQuote: text("owner_quote").notNull(),
    timing: jsonb("timing").$type<Timing>().notNull(),
    tz: text("tz").notNull(),
    nextRunAt: ts("next_run_at"),
    active: boolean("active").notNull().default(true),
    tier: text("tier", { enum: SCHEDULE_TIERS }).notNull().default("main"),
    /** "Only tell me what changed": the last reported result is kept as the baseline. */
    reportOnlyChanges: boolean("report_only_changes").notNull().default(false),
    baseline: text("baseline"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    pausedReason: text("paused_reason"),
    lastRunAt: ts("last_run_at"),
    lastTaskId: uuid("last_task_id"),
    estMonthlyUsd: real("est_monthly_usd"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: ts("archived_at"),
  },
  (t) => [index("schedules_due_idx").on(t.active, t.nextRunAt)],
);

/**
 * A background run: one goal the agent works on outside the chat turn (started from chat, by a
 * schedule, or from the dashboard). Finished statuses are final. `steps` keeps the last 50.
 */
export const agentTasks = pgTable(
  "agent_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    goal: text("goal").notNull(),
    doneWhen: text("done_when"),
    status: text("status", { enum: AGENT_TASK_STATUSES }).notNull().default("queued"),
    origin: text("origin", { enum: AGENT_TASK_ORIGINS }).notNull(),
    scheduleId: uuid("schedule_id").references(() => schedules.id, { onDelete: "set null" }),
    /** The owner's verbatim words that authorised it (permissions are bound to these). */
    ownerQuote: text("owner_quote").notNull(),
    sourceMessageId: bigint("source_message_id", { mode: "number" }),
    nowLine: text("now_line"),
    steps: jsonb("steps").$type<TaskStep[]>().notNull().default([]),
    /** Final text posted to the owner (null when quiet or nothing to say). */
    result: text("result"),
    /** The run ended with NO_REPLY: nothing to report. */
    quiet: boolean("quiet").notNull().default(false),
    error: text("error"),
    costUsd: real("cost_usd").notNull().default(0),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("agent_tasks_status_idx").on(t.status, t.createdAt), index("agent_tasks_schedule_idx").on(t.scheduleId, t.createdAt)],
);
