/**
 * The proactive observer, run every few minutes. Design adapted from nod's proactivity engine
 * (Apache-2.0): code checks signals before any model call; a cheap decider screens; the model
 * prepares the actual work (a draft, a plan), not just a reminder; code decides delivery.
 *
 *   tick → detectors (code) → upsert matters (evidence hash) → due matters?
 *        → delivery rules (code: snooze/mode/quiet/budget/"fewer of these") → decider screen
 *        → proactive budget check (worst case) → prepare (LLM) → send with buttons
 */
import {
  APP_EVENT_MATTER_TYPE,
  appEventCandidates,
  reshuffleIfSlipped,
  DETECTOR_TYPES,
  HEARTBEAT_MATTER_TYPE,
  type Matter,
  buildDayContext,
  decideDelivery,
  deferMatter,
  detectMatters,
  dueMatters,
  formatLocal,
  holdMatter,
  interruptsSince,
  localDate,
  localToDate,
  markOffered,
  rejectionRate,
  renderDay,
  resolveMissing,
  setPrepared,
  spendSince,
  upsertMatter,
  type DayContext,
} from "@steward/core";
import { z } from "zod";
import { memoryBlock } from "./context.ts";
import type { Decider } from "./decider.ts";
import { type LlmDeps, structured } from "./llm.ts";
import { ROUTES, worstCaseUsd } from "./models.ts";
import { BACKGROUND_WEB_ROUTE, PEOPLE_MATTER_TYPES, preparePeopleMatter } from "./people.ts";
import type { WebAccess } from "./tools-web.ts";

export interface Button {
  text: string;
  data: string;
}
export interface Notifier {
  /** Send a message; returns the Telegram message id. */
  send(text: string, buttons?: Button[][]): Promise<number | undefined>;
}

export interface ObserverDeps extends LlmDeps {
  decider: Decider;
  notify: Notifier;
  /** Separate allowance for background work, inside the overall daily cap. */
  proactiveBudgetUsd?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /** Exa search for meeting briefs (people.ts), when connected. */
  web?: WebAccess;
}

/** Spend that counts against the proactive allowance. */
/**
 * Routes that count against the background allowance (`embeddings` = semantic-memory indexing, apps/server/src/ai-models.ts;
 * `task_scheduled` = scheduled background task runs, apps/server/src/tasks/runner.ts — owner-started task runs use `task`).
 */
export const PROACTIVE_ROUTES = ["observer", "decide", "morning_brief", "evening_checkout", "classify", "memory_reflect", "conversation_checkpoint", "day_summary", "reminder_prompt", "heartbeat", "routine_propose", "user_model", BACKGROUND_WEB_ROUTE, "embeddings", "task_scheduled"];
const SCREEN_THRESHOLD = 0.35;

export interface TickReport {
  candidates: number;
  due: number;
  sent: string[];
  deferred: string[];
  held: string[];
  skipped?: string;
}

function nextMorning(ctx: DayContext): Date {
  const tomorrow = localDate(new Date(ctx.now.getTime() + 86_400_000), ctx.tz);
  return localToDate(tomorrow, ctx.profile.settings.morningBriefTime, ctx.tz);
}

export function buttonsFor(m: Pick<Matter, "id" | "type" | "taskId">): Button[][] {
  const id = m.id.slice(0, 8);
  const b = (text: string, action: string): Button => ({ text, data: `m:${id}:${action}` });
  // Deadline risk acts on the task (buttons.ts `dl:`): plan it, move the deadline, or drop it.
  const dl = (text: string, action: string): Button => ({ text, data: `dl:${m.taskId!.slice(0, 8)}:${action}` });
  if (m.type === "deadline_risk" && m.taskId) return [[dl("📅 Plan it", "plan"), dl("➡ Deadline +1 day", "move"), dl("🗑 Drop", "drop")]];
  // Keep in touch acts on the person (buttons.ts `pp:`): Done logs contact now.
  const pp = (text: string, action: string): Button => ({ text, data: `pp:${id}:${action}` });
  if (m.type === "keep_in_touch") return [[pp("✅ Done", "done"), pp("⏰ In a week", "snooze"), pp("🙅 Not useful", "no")]];
  if (m.type === "meeting_prep") return [[b("👍 Thanks", "ok"), b("🙅 Not useful", "no")]];
  switch (m.type) {
    case "free_gap":
      return [[b("▶ Start focus", "focus"), b("☕ Break", "break"), b("🙅 Not now", "no")]];
    case "plan_slipping":
      return [[b("🔄 Rescue plan", "replan"), b("👍 I'm fine", "ok")]];
    case "goal_neglected":
      return [[b("📅 30m tomorrow", "plan"), b("🙅 Not now", "no")]];
    case "learning_stalled":
      return [[b("▶ 20 min now", "learn20"), b("📅 Tomorrow", "later24"), b("🙅 Not now", "no")]];
    case "drift":
      return [[b("☕ It's a break", "wasbreak"), b("▶ Back to it (45m)", "focus45"), b("🙅 Leave me be", "no")]];
    default:
      return [[b("✅ Done", "done"), b("⏰ In 3h", "later"), b("🙅 Not useful", "no")]];
  }
}

const PrepareSchema = z.object({
  interrupt: z.boolean(),
  message: z.string(),
  prepared: z.string(),
});

async function prepare(deps: ObserverDeps, ctx: DayContext, m: Matter) {
  return structured(deps, {
    route: ROUTES.observe,
    routeName: "observer",
    system: `You are Steward's background observer. A detector flagged a matter for the user. Decide whether it is worth interrupting them now, and prepare the work so acting on it takes seconds.
- interrupt=false if acting now wouldn't change anything, or it is routine. Silence is the default.
- message: one or two sentences (max 40 words) stating the concrete finding and why now. No guilt, no lectures.
- prepared: the actual help (max 120 words). For a promise to a person: a ready-to-send draft message. For a due task: the first 2-3 concrete steps. For a free gap: one specific suggestion that fits the time. For a slipping plan: if the timetable in the data was just reshuffled, present that timetable for the rest of the day (don't invent different times) and say in one line what moved or no longer fits; otherwise a realistic rescue plan for the rest of the day. For a neglected goal: one 30-minute next step. For a stalled learning track: name the single next queued item and the smallest first step. For a deadline risk: use only the numbers in the matter (never compute your own), and name the smallest way to make it fit (a block today, a later deadline, or dropping it). For drift: no judgement at all; offer the single easiest way back in (the smallest next step of the top planned item), and make clear a break is a fine answer.
Plain text for Telegram, "•" bullets, absolute dates. Never invent facts not in the data.`,
    user: `${await memoryBlock(deps.db, ctx.profile)}

Now: ${formatLocal(ctx.now, ctx.tz)}
Matter: ${m.summary}
Type: ${m.type} · impact ${m.impact}${m.deadline ? ` · deadline ${formatLocal(m.deadline, ctx.tz)}` : ""}

${renderDay(ctx)}`,
    schema: PrepareSchema,
  });
}

export async function observerTick(deps: ObserverDeps, now = (deps.now ?? (() => new Date()))()): Promise<TickReport> {
  const { db } = deps;
  const report: TickReport = { candidates: 0, due: 0, sent: [], deferred: [], held: [] };
  let ctx = await buildDayContext(db, now);
  if (ctx.mode?.kind === "paused") return { ...report, skipped: "paused" };

  // 0. A planned block slipped? Reshuffle the rest of the day (code only); the detector below tells the user.
  if (await reshuffleIfSlipped(db, ctx)) ctx = await buildDayContext(db, now);

  // 1. Detect (code only) and reconcile matters.
  const candidates = await detectMatters(db, ctx);
  report.candidates = candidates.length;
  for (const c of candidates) await upsertMatter(db, c, now);
  await resolveMissing(db, [...DETECTOR_TYPES], candidates.map((c) => c.key));
  // 1b. Connected apps' events (MCP Events, services/apps.ts): one matter per event, not in DETECTOR_TYPES.
  for (const c of await appEventCandidates(db, now, ctx.tz)) await upsertMatter(db, c, now);

  // 2. Anything due? If not, no model call at all.
  const due = await dueMatters(db, now, 5);
  report.due = due.length;
  if (due.length === 0) return report;

  const dayStart = localToDate(ctx.day, "00:00", ctx.tz);
  let interrupts = await interruptsSince(db, dayStart);
  const morning = nextMorning(ctx);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000);

  for (const m of due) {
    try {
      // 3. Delivery rules first: cheapest check, and they don't need the model.
      const delivery = decideDelivery({
        matter: m,
        now,
        tz: ctx.tz,
        quiet: ctx.profile.settings.quietHours,
        mode: ctx.mode ? { kind: ctx.mode.kind, until: ctx.mode.until } : null,
        interruptsToday: interrupts,
        dailyBudget: ctx.profile.settings.nudgeBudget,
        rejection: await rejectionRate(db, m.type, thirtyDaysAgo),
        nextMorning: morning,
        muted: ctx.profile.settings.mutedNudgeTypes.includes(m.type),
      });
      if (delivery.action === "defer") {
        await deferMatter(db, m.id, delivery.until);
        report.deferred.push(`${m.key} (${delivery.reason})`);
        continue;
      }
      if (delivery.action === "hold") {
        await holdMatter(db, m.id, new Date(now.getTime() + 86_400_000));
        report.held.push(`${m.key} (${delivery.reason})`);
        continue;
      }

      // 3b. Reflective heartbeat findings (heartbeat.ts) already carry the fast model's judgement and
      //     message: no screen, no second model call. Delivery rules above still applied.
      //     App events (MCP Events) are sent as their code-built summary: the payload is outside
      //     text, so it never reaches a model here.
      if (m.type === HEARTBEAT_MATTER_TYPE || m.type === APP_EVENT_MATTER_TYPE) {
        const text = (m.prepared ?? m.summary).trim();
        const messageId = await deps.notify.send(text, buttonsFor(m));
        await markOffered(db, m, text, now, messageId);
        interrupts++;
        report.sent.push(m.key);
        continue;
      }

      // 4. Cheap screen on non-sensitive features only (see decider.ts privacy rule).
      const hoursToDeadline = m.deadline ? Math.round((m.deadline.getTime() - now.getTime()) / 3_600_000) : null;
      const p = await deps.decider.yes(
        "Would a thoughtful personal chief of staff interrupt the user about this right now?",
        {
          matter_type: m.type,
          impact: m.impact,
          hours_to_deadline: hoursToDeadline,
          local_hour: Math.floor(ctx.minuteNow / 60),
          interrupts_today: interrupts,
          daily_interrupt_budget: ctx.profile.settings.nudgeBudget,
          calendar_events_today: ctx.events.length,
        },
      );
      if (p < SCREEN_THRESHOLD) {
        await holdMatter(db, m.id, new Date(now.getTime() + 12 * 3_600_000));
        report.held.push(`${m.key} (screen p=${p.toFixed(2)})`);
        continue;
      }

      // 5. Proactive allowance: reserve the worst case before calling the model.
      const spent = await spendSince(db, dayStart, PROACTIVE_ROUTES);
      if (spent + worstCaseUsd(ROUTES.observe, 6_000) > (deps.proactiveBudgetUsd ?? 0.5)) {
        await deferMatter(db, m.id, morning);
        report.deferred.push(`${m.key} (proactive budget)`);
        continue;
      }

      // 6. Prepare the actual work, and let the model veto routine interruptions.
      const out = PEOPLE_MATTER_TYPES.has(m.type)
        ? await preparePeopleMatter({ ...deps, proactiveRoutes: PROACTIVE_ROUTES }, ctx, m)
        : await prepare(deps, ctx, m);
      await setPrepared(db, m.id, out.prepared);
      if (!out.interrupt) {
        await holdMatter(db, m.id, new Date(now.getTime() + 86_400_000));
        report.held.push(`${m.key} (model: not worth interrupting)`);
        continue;
      }

      // 7. Deliver.
      const text = `${out.message}\n\n${out.prepared}`.trim();
      const messageId = await deps.notify.send(text, buttonsFor(m));
      await markOffered(db, m, text, now, messageId);
      interrupts++;
      report.sent.push(m.key);
    } catch (err) {
      // Back off this matter; never let one failure stop the tick.
      await deferMatter(db, m.id, new Date(now.getTime() + 30 * 60_000));
      deps.log?.("observer matter failed", { key: m.key, err: err instanceof Error ? err.message : String(err) });
    }
  }
  return report;
}
