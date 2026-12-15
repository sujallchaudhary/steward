/**
 * Activity: ingestion of summarised blocks from devices, categorisation, and the day summary
 * (category minutes, coverage, untracked gaps, intentional vs unplanned leisure).
 */
import { TZDate } from "@date-fns/tz";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { activityBlocks, categoryRules, deviceEvents, modes } from "../db/schema.ts";
import {
  CATEGORIES,
  type Category,
  type Rule,
  SEED_RULES,
  categorize,
  categoryKind,
  compileRules,
  exactPattern,
  isCategory,
} from "../planning/categories.ts";
import { minuteToHHmm } from "../planning/slots.ts";
import { localDate, localToDate } from "../time.ts";
import type { CalendarEvent } from "./calendar.ts";

export interface IngestBlock {
  /** Slot start/end (ISO). */
  start: string;
  end: string;
  seconds: number;
  source: "mac" | "ios";
  /** Device label for this block (e.g. "MacBook", "iPhone"). */
  device?: string;
  app?: string | null;
  domain?: string | null;
}

export async function loadRules(db: DB) {
  const learned = await db.select().from(categoryRules);
  return compileRules([...learned.map((r) => ({ ...r }) as Rule), ...SEED_RULES]);
}

const keyFor = (b: IngestBlock) => `${b.source}:${b.device ?? "-"}:${b.start}:${b.app ?? "-"}:${b.domain ?? "-"}`;

/** Upsert blocks idempotently (re-sent slots replace their earlier values). */
export async function ingestBlocks(db: DB, blocks: IngestBlock[]): Promise<{ stored: number; uncategorized: number }> {
  const rules = await loadRules(db);
  let uncategorized = 0;
  for (const b of blocks) {
    const seconds = Math.max(0, Math.min(Math.round(b.seconds), 24 * 3600));
    if (seconds === 0) continue;
    const category = categorize(rules, b);
    if (!category) uncategorized++;
    const values = {
      extKey: keyFor(b),
      start: new Date(b.start),
      end: new Date(b.end),
      seconds,
      source: b.source,
      device: b.device ?? null,
      app: b.app?.slice(0, 200) ?? null,
      domain: b.domain?.slice(0, 200) ?? null,
      category,
    };
    await db
      .insert(activityBlocks)
      .values(values)
      .onConflictDoUpdate({ target: activityBlocks.extKey, set: { seconds: values.seconds, end: values.end, category: values.category } });
  }
  return { stored: blocks.length, uncategorized };
}

/** Distinct app/domain pairs with no category yet (input for LLM classification). */
export async function uncategorizedItems(db: DB, since: Date, limit = 50) {
  return db
    .select({
      app: activityBlocks.app,
      domain: activityBlocks.domain,
      seconds: sql<number>`sum(${activityBlocks.seconds})::int`,
    })
    .from(activityBlocks)
    .where(and(isNull(activityBlocks.category), gte(activityBlocks.start, since)))
    .groupBy(activityBlocks.app, activityBlocks.domain)
    .orderBy(desc(sql`sum(${activityBlocks.seconds})`))
    .limit(limit);
}

/**
 * Save a category rule for one exact app or domain and re-label matching history.
 * `origin` is "user_correction" when the user says so, "llm" when the classifier learned it.
 */
export async function setCategory(
  db: DB,
  target: { field: "app" | "domain"; value: string },
  category: Category,
  origin: "user_correction" | "llm" = "user_correction",
): Promise<number> {
  const pattern = exactPattern(target.value);
  const existing = await db
    .select()
    .from(categoryRules)
    .where(and(eq(categoryRules.field, target.field), eq(categoryRules.pattern, pattern)));
  if (existing[0]) {
    // An LLM guess never overrides something the user said.
    if (existing[0].origin === "user_correction" && origin === "llm") return 0;
    await db.update(categoryRules).set({ category, origin }).where(eq(categoryRules.id, existing[0].id));
  } else {
    await db.insert(categoryRules).values({ field: target.field, pattern, category, origin });
  }
  // App rules only re-label app-level blocks (a browser's per-domain blocks keep their domain category);
  // LLM labels only fill blanks, user corrections overwrite.
  const match =
    target.field === "app"
      ? and(eq(activityBlocks.app, target.value), isNull(activityBlocks.domain))
      : eq(activityBlocks.domain, target.value);
  const where = origin === "llm" ? and(match, isNull(activityBlocks.category)) : match;
  const rows = await db.update(activityBlocks).set({ category }).where(where).returning({ id: activityBlocks.id });
  return rows.length;
}

// ---------- Summary ----------
export interface ActivitySummary {
  day: string;
  /** Minutes per category (all sources). */
  byCategory: Array<{ category: string; label: string; kind: string; minutes: number }>;
  bySource: Record<string, number>;
  top: Array<{ name: string; kind: "app" | "domain"; source: string; category: string | null; minutes: number }>;
  /** 96 quarter-hour slots: dominant category (or null if nothing tracked). */
  slots: Array<{ start: number; category: string | null; seconds: number }>;
  trackedMinutes: number;
  /** Tracked share of waking minutes elapsed so far (0..1). */
  coverage: number;
  /** Waking periods ≥ 60 min with no tracked activity and no calendar event. */
  untracked: Array<{ start: number; end: number }>;
  firstActivity: string | null;
  lastActivity: string | null;
  leisureMinutes: number;
  /** Leisure inside a declared break/off/sleep: never counted against the user. */
  intentionalLeisureMinutes: number;
  unplannedLeisureMinutes: number;
}

const SLOT = 15;
const minuteOf = (d: Date, tz: string) => {
  const l = new TZDate(d, tz);
  return l.getHours() * 60 + l.getMinutes();
};

type ModeRow = typeof modes.$inferSelect;
export function inRestMode(at: Date, modeRows: ModeRow[]): boolean {
  return modeRows.some((m) => {
    if (m.kind !== "break" && m.kind !== "off" && m.kind !== "sleep") return false;
    const end = m.endedAt ?? m.until ?? new Date(8.64e15);
    return m.startedAt <= at && at < end;
  });
}

async function modesBetween(db: DB, from: Date, to: Date) {
  return db
    .select()
    .from(modes)
    .where(and(lt(modes.startedAt, to), or(isNull(modes.endedAt), gt(modes.endedAt, from))));
}

export async function activitySummary(
  db: DB,
  opts: { day: string; tz: string; now: Date; wake: string; sleep: string; events?: CalendarEvent[] },
): Promise<ActivitySummary> {
  const { day, tz, now } = opts;
  const from = localToDate(day, "00:00", tz);
  const to = new Date(from.getTime() + 25 * 3_600_000);
  const [blocks, modeRows] = await Promise.all([
    db
      .select()
      .from(activityBlocks)
      .where(and(gte(activityBlocks.start, from), lt(activityBlocks.start, to)))
      .orderBy(asc(activityBlocks.start)),
    modesBetween(db, from, to),
  ]);
  const todays = blocks.filter((b) => localDate(b.start, tz) === day);

  const catSecs = new Map<string, number>();
  const bySource: Record<string, number> = {};
  const items = new Map<string, { name: string; kind: "app" | "domain"; source: string; category: string | null; seconds: number }>();
  const slotCats: Array<Map<string, number>> = Array.from({ length: 96 }, () => new Map());
  const slotTotal = new Array<number>(96).fill(0);
  let leisure = 0;
  let intentional = 0;

  for (const b of todays) {
    const cat = b.category ?? "other";
    catSecs.set(cat, (catSecs.get(cat) ?? 0) + b.seconds);
    bySource[b.source] = (bySource[b.source] ?? 0) + b.seconds / 60;
    const name = b.domain ?? b.app ?? "unknown";
    const key = `${b.source}:${name}`;
    const it = items.get(key) ?? { name, kind: b.domain ? ("domain" as const) : ("app" as const), source: b.source, category: b.category, seconds: 0 };
    it.seconds += b.seconds;
    items.set(key, it);
    const slot = Math.min(95, Math.floor(minuteOf(b.start, tz) / SLOT));
    slotCats[slot]!.set(cat, (slotCats[slot]!.get(cat) ?? 0) + b.seconds);
    slotTotal[slot] = Math.min(SLOT * 60, slotTotal[slot]! + b.seconds);
    if (categoryKind(b.category) === "leisure") {
      leisure += b.seconds;
      if (inRestMode(b.start, modeRows)) intentional += b.seconds;
    }
  }

  // Waking day starts at the configured wake time, or earlier if the user was already active.
  const firstSlot = todays[0] ? Math.floor(minuteOf(todays[0].start, tz) / SLOT) : 96;
  const wake = Math.min(Math.floor(hhmm(opts.wake) / SLOT), Math.max(firstSlot, Math.floor((4 * 60) / SLOT)));
  const sleepMin = hhmm(opts.sleep);
  const lastSlot = localDate(now, tz) === day ? Math.floor(minuteOf(now, tz) / SLOT) : sleepMin > hhmm(opts.wake) ? Math.ceil(sleepMin / SLOT) : 96;
  const busy = new Array<boolean>(96).fill(false);
  for (const e of opts.events ?? []) {
    if (e.allDay || !e.busy) continue;
    const s = localDate(e.start, tz) === day ? Math.floor(minuteOf(e.start, tz) / SLOT) : 0;
    const en = localDate(e.end, tz) === day ? Math.ceil(minuteOf(e.end, tz) / SLOT) : 96;
    for (let i = s; i < en; i++) busy[i] = true;
  }
  // Declared breaks/off/sleep are accounted for: never ask "what happened?" about them.
  for (let i = 0; i < 96; i++) if (inRestMode(new Date(from.getTime() + i * SLOT * 60_000), modeRows)) busy[i] = true;
  const untracked: Array<{ start: number; end: number }> = [];
  let runStart: number | null = null;
  for (let i = wake; i <= lastSlot && i < 96; i++) {
    const empty = slotTotal[i] === 0 && !busy[i] && i < lastSlot;
    if (empty && runStart === null) runStart = i;
    if (!empty && runStart !== null) {
      if ((i - runStart) * SLOT >= 60) untracked.push({ start: runStart * SLOT, end: i * SLOT });
      runStart = null;
    }
  }
  const tracked = slotTotal.reduce((s, x) => s + x, 0) / 60;
  const wakingElapsed = Math.max(0, (lastSlot - wake) * SLOT);

  return {
    day,
    byCategory: [...catSecs.entries()]
      .map(([category, secs]) => ({
        category,
        label: isCategory(category) ? CATEGORIES[category].label : category,
        kind: categoryKind(category) ?? "neutral",
        minutes: Math.round(secs / 60),
      }))
      .sort((a, b) => b.minutes - a.minutes),
    bySource: Object.fromEntries(Object.entries(bySource).map(([k, v]) => [k, Math.round(v)])),
    top: [...items.values()]
      .sort((a, b) => b.seconds - a.seconds)
      .slice(0, 15)
      .map(({ seconds, ...rest }) => ({ ...rest, minutes: Math.round(seconds / 60) })),
    slots: slotCats.map((m, i) => {
      let best: string | null = null;
      let bestSecs = 0;
      for (const [c, s] of m) if (s > bestSecs) [best, bestSecs] = [c, s];
      return { start: i * SLOT, category: best, seconds: slotTotal[i]! };
    }),
    trackedMinutes: Math.round(tracked),
    coverage: wakingElapsed > 0 ? Math.min(1, tracked / wakingElapsed) : 0,
    untracked,
    firstActivity: todays[0]?.start.toISOString() ?? null,
    lastActivity: todays.at(-1)?.end.toISOString() ?? null,
    leisureMinutes: Math.round(leisure / 60),
    intentionalLeisureMinutes: Math.round(intentional / 60),
    unplannedLeisureMinutes: Math.round((leisure - intentional) / 60),
  };
}

const hhmm = (s: string) => {
  const [h, m] = s.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

export function renderActivity(s: ActivitySummary): string {
  if (s.trackedMinutes === 0) return "Tracked activity today: none yet (no device data).";
  const cats = s.byCategory.filter((c) => c.minutes >= 5).map((c) => `${c.label} ${c.minutes}m`).join(", ");
  const lines = [`Tracked activity today (${Math.round(s.coverage * 100)}% of waking time so far): ${cats}`];
  if (s.leisureMinutes) {
    lines.push(`Leisure: ${s.leisureMinutes}m (${s.intentionalLeisureMinutes}m during declared breaks, ${s.unplannedLeisureMinutes}m unplanned)`);
  }
  if (s.untracked.length) lines.push(`Untracked periods: ${s.untracked.map((u) => `${minuteToHHmm(u.start)}-${minuteToHHmm(u.end)}`).join(", ")}`);
  return lines.join("\n");
}

/**
 * Leisure in the last `windowMin` minutes that was NOT inside a declared break (Mac + Screen Time
 * blocks, plus phone sessions from Shortcuts events). Input for the drift detector.
 */
export async function recentUnplannedLeisure(db: DB, now: Date, windowMin = 75): Promise<{ minutes: number; topCategory: string | null }> {
  const from = new Date(now.getTime() - windowMin * 60_000);
  const [blocks, modeRows, events] = await Promise.all([
    db.select().from(activityBlocks).where(and(gte(activityBlocks.start, from), lt(activityBlocks.start, now))),
    modesBetween(db, from, now),
    db
      .select()
      .from(deviceEvents)
      .where(and(inArray(deviceEvents.type, ["app_open", "app_close"]), gte(deviceEvents.at, new Date(from.getTime() - 3 * 3_600_000))))
      .orderBy(asc(deviceEvents.at)),
  ]);
  const rules = await loadRules(db);
  const perCat = new Map<string, number>();
  for (const b of blocks) {
    if (categoryKind(b.category) !== "leisure" || inRestMode(b.start, modeRows)) continue;
    perCat.set(b.category!, (perCat.get(b.category!) ?? 0) + b.seconds);
  }
  for (const s of phoneSessions(events, now)) {
    const cat = categorize(rules, { app: s.app });
    if (categoryKind(cat) !== "leisure") continue;
    const start = Math.max(s.start.getTime(), from.getTime());
    const end = Math.min(s.end.getTime(), now.getTime());
    if (end <= start || inRestMode(new Date(start), modeRows)) continue;
    perCat.set(cat!, (perCat.get(cat!) ?? 0) + (end - start) / 1000);
  }
  let top: string | null = null;
  let total = 0;
  for (const [c, secs] of perCat) {
    total += secs;
    if (!top || secs > (perCat.get(top) ?? 0)) top = c;
  }
  return { minutes: Math.round(total / 60), topCategory: top };
}

/** Pair Shortcuts app_open/app_close events into sessions; an open without a close runs until now (max 3h). */
export function phoneSessions(
  events: Array<{ type: string; app: string | null; at: Date }>,
  now: Date,
): Array<{ app: string; start: Date; end: Date }> {
  const open = new Map<string, Date>();
  const out: Array<{ app: string; start: Date; end: Date }> = [];
  const cap = (start: Date, end: Date) => new Date(Math.min(end.getTime(), start.getTime() + 3 * 3_600_000));
  for (const e of events) {
    if (!e.app) continue;
    if (e.type === "app_open") {
      if (!open.has(e.app)) open.set(e.app, e.at);
    } else if (e.type === "app_close") {
      const start = open.get(e.app);
      if (start && e.at > start) out.push({ app: e.app, start, end: cap(start, e.at) });
      open.delete(e.app);
    }
  }
  for (const [app, start] of open) out.push({ app, start, end: cap(start, now) });
  return out;
}

/** Earliest wake signal today: a Shortcuts "wake" event, or the first activity after 04:00. */
export async function wakeTime(db: DB, day: string, tz: string): Promise<Date | null> {
  const from = localToDate(day, "04:00", tz);
  const to = localToDate(day, "14:00", tz);
  const [ev] = await db
    .select({ at: deviceEvents.at })
    .from(deviceEvents)
    .where(and(inArray(deviceEvents.type, ["wake", "focus_off"]), gte(deviceEvents.at, from), lt(deviceEvents.at, to)))
    .orderBy(asc(deviceEvents.at))
    .limit(1);
  const [blk] = await db
    .select({ at: activityBlocks.start })
    .from(activityBlocks)
    .where(and(gte(activityBlocks.start, from), lt(activityBlocks.start, to)))
    .orderBy(asc(activityBlocks.start))
    .limit(1);
  const candidates = [ev?.at, blk?.at].filter((d): d is Date => Boolean(d));
  return candidates.length ? new Date(Math.min(...candidates.map((d) => d.getTime()))) : null;
}

/** Retention guardrail: raw blocks older than `days` are deleted (summaries live in reviews). */
export async function pruneActivity(db: DB, now: Date, days = 90): Promise<number> {
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const a = await db.delete(activityBlocks).where(lt(activityBlocks.start, cutoff)).returning({ id: activityBlocks.id });
  await db.delete(deviceEvents).where(lt(deviceEvents.at, cutoff));
  return a.length;
}
