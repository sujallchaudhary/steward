/**
 * What a button press does, independent of the chat app. Telegram shows `toast` as a
 * notification; WhatsApp (numbered replies) sends it as a message. `follow` is sent to the agent.
 */
import {
  type DB,
  type DueRecallCard,
  RECALL_RATINGS,
  addMinutesTo,
  countDueRecallCards,
  dropRecallCard,
  dueRecallCards,
  recallLeftToday,
  recallSettings,
  splitRecallCard,
  formatInterval,
  getRecallCard,
  previewRecallIntervals,
  reviewRecallCard,
  shortId,
  shortInterval,
  suspendRecallCard,
  syncRecallCards,
  completeMilestone,
  completeTask,
  answerMatter,
  answerKeepInTouch,
  buildDayContext,
  createTask,
  formatLocalShort,
  minuteToHHmm,
  planTaskSoon,
  tasks,
  updateTask,
  weekdayShort,
  endMode,
  getProfile,
  learningItems,
  learningTracks,
  listInsights,
  localDate,
  matters,
  milestoneReadyToClose,
  rankedOpenTasks,
  resolveGoalId,
  resolveId,
  resolveItemId,
  resolveTaskId,
  resolveTrackId,
  respondInsight,
  respondToMatter,
  saveWeeklyPlan,
  setMode,
  touchGoal,
  updateLearningItem,
  updateProfile,
  weeklyPlanFor,
} from "@steward/core";
import { type Button, type LlmDeps, startLearningSession, suggestRecallSplit } from "@steward/brain";
import { eq } from "drizzle-orm";
import { reminderButton } from "./reminders.ts";
import { patternManualButton, routineButton } from "./routines.ts";

export interface ButtonDeps {
  db: DB;
  tz: () => Promise<string>;
  decideApproval?: (id: string, decision: "approve" | "decline") => Promise<{ status: string; result: string | null }>;
  /** Cheap model for session goals; absent (or failing) = the deterministic plan. Read per press. */
  llm?: () => LlmDeps | undefined;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface ButtonResult {
  toast: string;
  replies: Array<{ text: string; buttons?: Button[][] }>;
  /** A message to hand to the agent afterwards (e.g. "make me a rescue plan"). */
  follow?: string;
}

export async function handleButton(deps: ButtonDeps, data: string, at: Date): Promise<ButtonResult> {
  const [kind, ref, action, arg] = data.split(":");
  const replies: ButtonResult["replies"] = [];
  let toast = "Done";
  let follow: string | undefined;


  if (kind === "m" && ref && action) {
    const id = await resolveId(deps.db, matters, matters.id, ref);
    const [m] = await deps.db.select().from(matters).where(eq(matters.id, id));
    if (!m) return { toast: "That item no longer exists.", replies, follow: undefined };
    switch (action) {
      case "done":
        await answerMatter(deps.db, id, "done", at);
        toast = "✅ Marked done";
        break;
      case "later":
        await answerMatter(deps.db, id, { snoozeMinutes: 180 }, at);
        toast = "⏰ I'll bring it back in 3 hours";
        break;
      case "no":
        await answerMatter(deps.db, id, "not_useful", at);
        toast = "Got it, fewer of these";
        break;
      case "focus":
        await setMode(deps.db, "focus", { until: addMinutesTo(at, 60), note: m.summary.slice(0, 80), taskId: m.taskId }, at);
        await respondToMatter(deps.db, id, "useful", at);
        await respondToMatter(deps.db, id, "done", at);
        toast = "🎯 Focus for 60 minutes";
        break;
      case "wasbreak":
        // Declared after the fact: the last 75 minutes become an intentional break (never counted as drift).
        await setMode(deps.db, "break", { until: addMinutesTo(at, 30), note: "declared after the fact" }, addMinutesTo(at, -75));
        await respondToMatter(deps.db, id, "done", at);
        toast = "☕ Logged as a break. Enjoy it.";
        break;
      case "focus45":
        await setMode(deps.db, "focus", { until: addMinutesTo(at, 45), note: "back on track" }, at);
        await respondToMatter(deps.db, id, "useful", at);
        await respondToMatter(deps.db, id, "done", at);
        toast = "🎯 45 minutes of focus. You've got this.";
        break;
      case "break":
        await setMode(deps.db, "break", { until: addMinutesTo(at, 30) }, at);
        await respondToMatter(deps.db, id, "done", at);
        toast = "☕ Enjoy the break";
        break;
      case "ok":
        await respondToMatter(deps.db, id, "done", at);
        toast = "👍";
        break;
      case "replan":
        await respondToMatter(deps.db, id, "useful", at);
        await respondToMatter(deps.db, id, "done", at);
        toast = "Making a rescue plan…";
        follow = "My day slipped. Make me a realistic rescue plan for the rest of today and save it.";
        break;
      case "plan": {
        const goalRef = m.key.split(":")[1];
        if (goalRef) {
          const goalId = await resolveGoalId(deps.db, goalRef);
          const tomorrow = localDate(addMinutesTo(at, 24 * 60), await deps.tz());
          await createTask(deps.db, { title: `30 minutes on: ${m.summary.match(/"(.+)"/)?.[1] ?? "goal"}`, goalId, estMin: 30, scheduledFor: tomorrow, status: "scheduled" }, at);
        }
        await respondToMatter(deps.db, id, "useful", at);
        await respondToMatter(deps.db, id, "done", at);
        toast = "📅 Added 30 minutes for tomorrow";
        break;
      }
    }
  } else if (kind === "l" && ref && action) {
    const itemId = await resolveItemId(deps.db, ref);
    const [item] = await deps.db.select().from(learningItems).where(eq(learningItems.id, itemId));
    if (!item) return { toast: "That item no longer exists.", replies, follow: undefined };
    if (action === "start") {
      const { plan } = await startLearningSession({ db: deps.db, llm: deps.llm?.() }, itemId, at);
      await setMode(deps.db, "focus", { until: addMinutesTo(at, Math.min(item.estMin ?? 30, 120)), note: `learning: ${item.title.slice(0, 60)}`, learningItemId: itemId }, at);
      toast = "▶ Enjoy. Focus mode is on.";
      replies.push({
        text: [`${item.title}${item.url ? `\n${item.url}` : ""}`, "", `🎯 Goal: ${plan.goal}`, ...(plan.milestone ? [`Milestone: ${plan.milestone}`] : [])].join("\n"),
        buttons: [[{ text: "✅ Finished", data: `l:${ref}:done` }, { text: "⏸ Later", data: `l:${ref}:pause` }]],
      });
    } else if (action === "done") {
      await updateLearningItem(deps.db, itemId, { status: "done" }, at);
      await endMode(deps.db, at);
      toast = "✅ Nice!";
      const qs = item.checkQuestions;
      replies.push({
        text: qs.length
          ? `Done: ${item.title}. Quick check, in your own words (just reply):\n${qs.map((q, i) => `${i + 1}. ${q}`).join("\n")}`
          : `Done: ${item.title}. What's one thing you'll remember from it? (just reply)`,
      });
      const offer = await milestoneReadyToClose(deps.db, itemId);
      if (offer) {
        const data = (a: string) => `lm:${shortId(offer.trackId)}:${a}:${offer.index}`;
        replies.push({
          text: `That was the last open item for this milestone of ${offer.trackTitle}. Mark “${offer.title}” done?`,
          buttons: [[{ text: "✅ Yes", data: data("yes") }, { text: "Not yet", data: data("no") }]],
        });
      }
    } else if (action === "pause") {
      await updateLearningItem(deps.db, itemId, { status: "queued" }, at).catch(() => {});
      await endMode(deps.db, at);
      toast = "⏸ Back in the queue";
    } else if (action === "drop") {
      await updateLearningItem(deps.db, itemId, { status: "dropped" }, at);
      toast = "🗑 Dropped";
    } else if (action === "ok") {
      await updateLearningItem(deps.db, itemId, { status: item.trackId ? "queued" : "backlog" }, at).catch(async () => {
        await updateLearningItem(deps.db, itemId, { status: "backlog" }, at);
      });
      toast = "👍 Added";
    } else if (action === "t" && arg) {
      await updateLearningItem(deps.db, itemId, { trackId: arg }, at);
      await updateLearningItem(deps.db, itemId, { status: "queued" }, at).catch(() => {});
      toast = "📚 Filed";
    }
  } else if (kind === "lm" && ref && action) {
    // Learning milestones: lm:<track>:yes|no|recs:<index>
    const index = Number(arg);
    if (!Number.isInteger(index) || index < 0) return { toast: "That milestone no longer exists.", replies, follow: undefined };
    if (action === "yes") {
      try {
        const r = await completeMilestone(deps.db, ref, index);
        toast = `✅ “${clip(r.completed.title, 60)}” done`;
        if (!r.next) {
          replies.push({ text: `That was the last milestone of ${r.track.title}. Want to close the track, or add what comes next? Just tell me.` });
        } else if (r.next.queued === 0) {
          replies.push({
            text: `Next up in ${r.track.title}: “${r.next.title}”. Nothing is queued for it yet. Want resources for it? Ask me "what should I learn next?" or tap below.`,
            buttons: [[{ text: "💡 Suggest resources", data: `lm:${ref}:recs:${r.next.index}` }]],
          });
        } else {
          replies.push({ text: `Next up in ${r.track.title}: “${r.next.title}” (${r.next.queued} queued).` });
        }
      } catch (err) {
        toast = (err as Error).message.slice(0, 180);
      }
    } else if (action === "no") {
      toast = "Okay, it stays open";
    } else if (action === "recs") {
      const [t] = await deps.db.select().from(learningTracks).where(eq(learningTracks.id, await resolveTrackId(deps.db, ref)));
      if (!t) return { toast: "That track no longer exists.", replies, follow: undefined };
      toast = "💡 Looking for resources…";
      follow = `What should I learn next for my ${t.title} track (${shortId(t.id)}), milestone “${t.roadmap[index]?.title ?? "next"}”? Suggest resources.`;
    }
  } else if (kind === "a" && ref && action) {
    if (!deps.decideApproval) return { toast: "Approvals aren't available here.", replies, follow: undefined };
    try {
      const r = await deps.decideApproval(ref, action === "yes" ? "approve" : "decline");
      toast = r.status === "executed" ? "✅ Done" : r.status === "declined" ? "❌ Declined" : `⚠️ ${r.status}`;
      if (r.status === "executed" || r.status === "failed") follow = undefined;
      if (r.result) replies.push({ text: r.status === "failed" ? `Couldn't do it: ${r.result}` : r.result });
    } catch (err) {
      toast = (err as Error).message.slice(0, 180);
    }
  } else if (kind === "w" && ref && action) {
    const plan = await weeklyPlanFor(deps.db, ref);
    if (action === "accept" && plan) {
      await saveWeeklyPlan(deps.db, ref, { priorities: plan.priorities, accepted: true, reviewId: plan.reviewId });
      toast = "✅ Locked in for next week";
    } else {
      toast = "Tell me what to change";
      replies.push({ text: "What should next week's priorities be? Edit freely, e.g. \"swap #2 for the tax filing\"." });
    }
  } else if (kind === "i" && ref && action) {
    const match = (await listInsights(deps.db, ["proposed"])).find((x) => x.id.startsWith(ref));
    if (match) await respondInsight(deps.db, match.id, action === "yes" ? "confirm" : "reject", at);
    toast = action === "yes" ? "👍 Noted. I'll keep that in mind" : "👎 Dropped";
  } else if (kind === "rt" && ref && action) {
    // Learned routines: rt:<id>:yes|no
    toast = await routineButton(deps.db, ref, action, at);
  } else if (kind === "pm" && ref && action === "manual") {
    // Picture of you: pm:<insight>:manual (keep the pattern and add it to the Manual of Me)
    toast = await patternManualButton(deps.db, ref, at);
  } else if (kind === "u" && ref && action) {
    const p = await getProfile(deps.db);
    const set = new Set(p.settings.mutedNudgeTypes);
    if (action === "mute") set.add(ref);
    await updateProfile(deps.db, { settings: { mutedNudgeTypes: [...set] } });
    toast = action === "mute" ? "🔕 Muted (urgent items still get through)" : "Keeping them";
  } else if (kind === "r" && ref === "morning") {
    toast = action === "ok" ? "👍 Plan locked in" : "Tell me what to change";
    if (action === "edit") follow = undefined;
    if (action === "edit") replies.push({ text: "What should change? e.g. \"swap the proposal for errands\" or \"I only have the afternoon\"." });
  } else if (kind === "q" && ref && action) {
    const r = await recallButton(deps.db, ref, action, arg === "n", at);
    toast = r.toast;
    replies.push(...r.replies);
  } else if (kind === "rm" && ref && action) {
    // Reminders: rm:<id>:done|10|60|tom
    toast = await reminderButton(deps.db, ref, action, at, await deps.tz());
  } else if (kind === "ql" && ref && action) {
    const r = await leechButton(deps, ref, action, at);
    toast = r.toast;
    replies.push(...r.replies);
    follow = r.follow;
  } else if (kind === "dl" && ref && action) {
    // Deadline risk: dl:<task>:plan|move|drop
    toast = await deadlineButton(deps, ref, action, at);
  } else if (kind === "pp" && ref && action) {
    // Keep in touch: pp:<matter>:done|snooze|no (done logs contact with the person now).
    toast = await answerKeepInTouch(deps.db, ref, action, at);
  } else if (kind === "f" && ref && action) {
    const minutes = Number(arg) || 30;
    const until = addMinutesTo(at, minutes);
    if (ref === "t") {
      const taskId = await resolveTaskId(deps.db, action);
      const t = (await rankedOpenTasks(deps.db, at, await deps.tz(), 50)).find((x) => x.id === taskId);
      await setMode(deps.db, "focus", { until, note: t?.title.slice(0, 80), taskId, goalId: t?.goalId ?? null }, at);
      toast = `🎯 Focus ${minutes}m${t ? `: ${t.title.slice(0, 40)}` : ""}`;
    } else if (ref === "g") {
      const goalId = await resolveGoalId(deps.db, action);
      await touchGoal(deps.db, goalId, at);
      await setMode(deps.db, "focus", { until, note: "goal time", goalId }, at);
      toast = `🎯 ${minutes} minutes on your goal`;
    } else {
      await setMode(deps.db, "break", { until }, at);
      toast = `☕ Rest ${minutes}m, guilt-free`;
    }
  }

  return { toast, replies, follow };
}

// ---------- Deadline risk (deterministic, no model call) ----------
async function deadlineButton(deps: ButtonDeps, ref: string, action: string, at: Date): Promise<string> {
  const taskId = await resolveTaskId(deps.db, ref).catch(() => null);
  const [task] = taskId ? await deps.db.select().from(tasks).where(eq(tasks.id, taskId)) : [];
  if (!task) return "That task no longer exists.";
  const [m] = await deps.db.select().from(matters).where(eq(matters.key, `deadline_risk:${task.id}`));
  const close = async () => {
    if (!m) return;
    await respondToMatter(deps.db, m.id, "useful", at);
    await respondToMatter(deps.db, m.id, "done", at);
  };
  if (task.status === "done" || task.status === "dropped") {
    await close();
    return `“${clip(task.title, 60)}” is already ${task.status === "done" ? "done" : "dropped"}.`;
  }
  const tz = await deps.tz();
  if (action === "plan") {
    const r = await planTaskSoon(deps.db, await buildDayContext(deps.db, at), task.id);
    await close();
    if (r.where === "later") return `📅 Planned for ${weekdayShort(r.date)} ${r.date} (tentative; see the week on Today)`;
    if (r.where === "today") return r.block ? `📅 On today's timetable: ${minuteToHHmm(r.block.start)}–${minuteToHHmm(r.block.end)}` : "Added to today's plan, but it doesn't fit in the time left. Move the deadline?";
    return "That task is already closed.";
  }
  if (action === "move") {
    const due = addMinutesTo(task.dueAt ?? at, 24 * 60);
    await updateTask(deps.db, task.id, { dueAt: due }, at);
    await close();
    return `➡ Deadline moved to ${formatLocalShort(due, tz)} (tell me if you want a different date)`;
  }
  if (action === "drop") {
    await updateTask(deps.db, task.id, { status: "dropped" }, at);
    await close();
    return `🗑 Dropped “${clip(task.title, 60)}”`;
  }
  return "Unknown action";
}

// ---------- Spaced recall (deterministic, no model call) ----------
const RATING_LABEL = { again: "😵 Again", hard: "😬 Hard", good: "🙂 Good", easy: "😎 Easy" } as const;

/** A recall question with a "Show answer" button. `chain` = after rating, ask the next due card (/quiz). */
export function recallQuestion(card: Pick<DueRecallCard, "id" | "prompt" | "itemTitle">, chain = false): { text: string; buttons: Button[][] } {
  const ref = shortId(card.id);
  const from = card.prompt.includes(card.itemTitle) ? "" : `\n(from “${card.itemTitle}”)`;
  return { text: `🧠 Quick recall\n${card.prompt}${from}`, buttons: [[{ text: "👀 Show answer", data: `q:${ref}:show${chain ? ":n" : ""}` }]] };
}

/** What to say when nothing (more) can be asked: nothing due, or today's cap reached. */
async function nothingLeft(db: DB, at: Date, finished: boolean): Promise<string> {
  const due = await countDueRecallCards(db, at);
  if (due > 0 && (await recallLeftToday(db, at)) === 0) {
    const { dailyCap } = await recallSettings(db);
    return `🧠 That's today's ${dailyCap} reviews done. The other ${due} wait for tomorrow (change the daily cap in Settings).`;
  }
  return finished
    ? "🎉 That's everything due. Nicely done."
    : "🧠 Nothing to recall right now. Cards come from your takeaways: finish something and tell me one thing you'll remember.";
}

/** /quiz on either channel: the weakest due card, then one after another until none are due (or the daily cap). */
export async function startQuiz(db: DB, at: Date): Promise<ButtonResult> {
  await syncRecallCards(db, at);
  const [next] = await dueRecallCards(db, at, 1);
  if (!next) return { toast: "", replies: [{ text: await nothingLeft(db, at, false) }] };
  return { toast: "", replies: [recallQuestion(next, true)] };
}

/** A leech: paused after too many lapses. Rewrite / Split / Drop. */
export function leechOffer(card: { id: string; prompt: string; lapses: number }): { text: string; buttons: Button[][] } {
  const ref = shortId(card.id);
  return {
    text: `🩹 “${clip(card.prompt, 200)}” has slipped ${card.lapses} times, so I've paused it. Cards like this usually ask for too much at once or are worded vaguely. What should we do with it?`,
    buttons: [
      [
        { text: "✏️ Rewrite", data: `ql:${ref}:rw` },
        { text: "✂️ Split", data: `ql:${ref}:sp` },
        { text: "🗑 Drop", data: `ql:${ref}:dr` },
      ],
    ],
  };
}

async function recallButton(db: DB, ref: string, action: string, chain: boolean, at: Date): Promise<Pick<ButtonResult, "toast" | "replies">> {
  if (ref === "-" && action === "next") return startQuiz(db, at);
  const card = await getRecallCard(db, ref).catch(() => null);
  if (!card) return { toast: "That card no longer exists.", replies: [] };
  const n = chain ? ":n" : "";
  if (action === "show") {
    const days = await previewRecallIntervals(card, at, (await recallSettings(db)).retention);
    return {
      toast: "",
      replies: [
        {
          text: `💡 ${card.answer}\n\nHow well did you remember it?`,
          buttons: [
            RECALL_RATINGS.map((r, i) => ({ text: `${RATING_LABEL[r]} · ${shortInterval(days[r])}`, data: `q:${ref}:${i + 1}${n}` })),
            [{ text: "🚫 Stop asking this one", data: `q:${ref}:x` }],
          ],
        },
      ],
    };
  }
  if (action === "x") {
    await suspendRecallCard(db, card.id, true, at);
    return { toast: "🚫 I won't ask that one again", replies: [] };
  }
  const rating = RECALL_RATINGS[Number(action) - 1];
  if (!rating) return { toast: "Unknown rating", replies: [] };
  const r = await reviewRecallCard(db, card.id, rating, at);
  const toast = r.lapsed || rating === "again" ? `🔁 I'll ask again in ${formatInterval(r.intervalDays)}` : `✅ Next review in ${formatInterval(r.intervalDays)}`;
  const replies: ButtonResult["replies"] = [];
  if (r.leech) replies.push(leechOffer({ id: card.id, prompt: card.prompt, lapses: Number(r.card.fsrs.lapses ?? 0) }));
  else if (rating === "again" && card.lens !== "main") {
    // A lens card only tests one part: after a miss, show the whole takeaway and where it came from.
    const [item] = await db.select().from(learningItems).where(eq(learningItems.id, card.learningItemId));
    if (item?.takeaway) replies.push({ text: `📖 From “${item.title}”: ${item.takeaway}${item.url ? `\n${item.url}` : ""}` });
  }
  if (!chain) return { toast, replies };
  const [next] = await dueRecallCards(db, at, 1, { avoidItemId: card.learningItemId });
  replies.push(next ? recallQuestion(next, true) : { text: await nothingLeft(db, at, true) });
  return { toast, replies };
}

async function leechButton(deps: ButtonDeps, ref: string, action: string, at: Date): Promise<Pick<ButtonResult, "toast" | "replies" | "follow">> {
  const card = await getRecallCard(deps.db, ref).catch(() => null);
  if (!card) return { toast: "That card no longer exists.", replies: [] };
  if (card.droppedAt) return { toast: "That card is already retired.", replies: [] };
  const short = shortId(card.id);
  if (action === "dr") {
    await dropRecallCard(deps.db, card.id, at);
    return { toast: "🗑 Dropped. I won't ask it again", replies: [] };
  }
  if (action === "rw") {
    return {
      toast: "✏️ Let's reword it",
      replies: [],
      follow: `My recall card ${short} keeps slipping (question: “${clip(card.prompt, 200)}”). Help me rewrite it: suggest one clearer, more focused question with a short answer from my takeaway, and save it with quiz_fix (rewrite) once I agree.`,
    };
  }
  if (action === "sp") {
    const [item] = await deps.db.select().from(learningItems).where(eq(learningItems.id, card.learningItemId));
    const parts = item ? await suggestRecallSplit(deps.llm?.(), card, item) : null;
    if (!parts) {
      return {
        toast: "Couldn't split it right now",
        replies: [{ text: "I couldn't find two smaller cards that stay true to your takeaway. Rewrite it in your own words instead, or drop it?", buttons: [[{ text: "✏️ Rewrite", data: `ql:${short}:rw` }, { text: "🗑 Drop", data: `ql:${short}:dr` }]] }],
      };
    }
    const made = await splitRecallCard(deps.db, card.id, parts, at);
    return {
      toast: "✂️ Split into 2 cards",
      replies: [{ text: `✂️ Replaced it with ${made.length} smaller cards, first asked tomorrow:\n${made.map((c, i) => `${i + 1}. ${c.prompt}`).join("\n")}` }],
    };
  }
  return { toast: "Unknown action", replies: [] };
}
