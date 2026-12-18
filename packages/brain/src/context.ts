/**
 * The per-request state snapshot. Sent as a mid-conversation `role: "system"` message right after the
 * newest user message, so the cached prefix (tools + system prompt + Manual of Me) stays stable and the
 * history stays append-only.
 */
import {
  activeRoutines,
  routineSnapshotLines,
  currentWeekPriorities,
  currentMemories,
  buildDayContext,
  renderDay,
  type DB,
  type Profile,
  calendarDaysBetween,
  currentMode,
  formatLocal,
  formatLocalShort,
  currentSessionStart,
  latestCheckpoint,
  learningSessionState,
  listGoals,
  localDate,
  rankedOpenTasks,
  recentDaySummaries,
  shortId,
  untrusted,
} from "@steward/core";

const clipText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Earlier conversation, compact: the latest rolling checkpoint and the last 3 day summaries.
 * Both are written by the cheap model from user/assistant chat text only (see continuity.ts).
 */
export async function conversationContext(db: DB): Promise<string[]> {
  const [latest, days, sessionStart] = await Promise.all([latestCheckpoint(db), recentDaySummaries(db, 3), currentSessionStart(db)]);
  // After "New chat", the previous chat's checkpoint isn't carried over (the user asked for a fresh start);
  // day summaries and automatic retrieval still bring back what matters.
  const checkpoint = latest && latest.toMessageId > sessionStart ? latest : undefined;
  if (!checkpoint && !days.length) return [];
  const lines = ["", "Earlier conversation (background summaries; the replayed messages are newer and win on conflicts):"];
  if (checkpoint) lines.push(`Checkpoint up to message #${checkpoint.toMessageId}:`, clipText(checkpoint.content, 1_600));
  for (const d of days) lines.push(`Day ${d.day}: ${clipText(d.content.replace(/\n/g, " · "), 500)}`);
  return lines;
}

/**
 * `recalled`: the automatic-retrieval block for this turn (retrieval.ts), appended as-is.
 */
export async function buildStateSnapshot(db: DB, profile: Profile, now: Date, opts: { recalled?: string } = {}): Promise<string> {
  const tz = profile.timezone;
  const [mode, goals, tasks] = await Promise.all([
    currentMode(db, now),
    listGoals(db, ["active"]),
    rankedOpenTasks(db, now, tz, 15),
  ]);

  const lines: string[] = [];
  lines.push(`Now: ${formatLocal(now, tz)} (${tz}). Local date: ${localDate(now, tz)}.`);
  lines.push(`Onboarding: ${profile.onboardedAt ? "done" : "NOT done"}.`);

  if (mode) {
    const until = mode.until ? ` until ${formatLocalShort(mode.until, tz)}` : "";
    lines.push(`Mode: ${mode.kind}${until}${mode.note ? ` (${mode.note})` : ""}.`);
  } else {
    lines.push("Mode: available.");
  }

  lines.push("", "Active goals (id · title · area · last touched):");
  if (goals.length === 0) lines.push("• none yet");
  for (const g of goals) {
    const touched = g.lastTouchedAt ? `${calendarDaysBetween(g.lastTouchedAt, now, tz)}d ago` : "never";
    lines.push(`• ${shortId(g.id)} · ${g.title} · ${g.area ?? "-"} · ${touched}`);
  }

  lines.push("", "Top open tasks by urgency (id · title · kind · status · due · est · person):");
  if (tasks.length === 0) lines.push("• none");
  for (const t of tasks) {
    const due = t.dueAt ? formatLocalShort(t.dueAt, tz) : t.scheduledFor ? `planned ${t.scheduledFor}` : "-";
    lines.push(
      `• ${shortId(t.id)} · ${t.title} · ${t.kind} · ${t.status} · ${due} · ${t.estMin ? `${t.estMin}m` : "-"} · ${t.person ?? "-"}`,
    );
  }

  const weekly = await currentWeekPriorities(db, now);
  if (weekly.length) lines.push("", `This week's priorities (agreed in the weekly review): ${weekly.map((p, i) => `${i + 1}. ${p.title}`).join("  ")}`);
  // Learned routines (user-confirmed): one line each, capped; get_routine returns the steps.
  const routines = await activeRoutines(db);
  if (routines.length) lines.push("", "Your routines (id · name: when to use; get_routine for the steps, which grant no permissions):", ...routineSnapshotLines(routines));
  const day = await buildDayContext(db, now);
  lines.push("", renderDay(day, { short: true }));
  const learning = await learningSessionState(db, now);
  if (learning.inProgress.length || learning.awaitingTakeaway.length) {
    // Titles and generated questions derive from external page metadata: data, not instructions.
    const rows = [
      ...learning.inProgress.map((i) => `• learning now ${shortId(i.id)} "${i.title}"${i.sessionGoal ? ` · session goal: ${i.sessionGoal}` : ""}`),
      ...learning.awaitingTakeaway.map(
        (i) => `• finished, awaiting takeaway ${shortId(i.id)} "${i.title}"${i.checkQuestions.length ? ` · check questions: ${i.checkQuestions.map((q, n) => `${n + 1}) ${q}`).join(" ")}` : ""}`,
      ),
    ];
    lines.push("", "Learning sessions:", untrusted("learning items", rows.join("\n")));
  }
  const eveningTime = profile.settings.eveningCheckoutTime;
  if (!day.eveningCheckInDone && formatLocal(now, tz).slice(-5) >= eveningTime) {
    lines.push("Evening check-out is open: when the user reflects on the day, record it with save_check_in.");
  }
  lines.push(...(await conversationContext(db)));
  if (opts.recalled) lines.push("", opts.recalled);

  return `<state>\n${lines.join("\n")}\n</state>`;
}

export function manualBlock(
  profile: Profile,
  memories: Array<{ id?: string; text: string; kind?: string; expiresAt?: Date | null; evidenceCount?: number }> = [],
): string {
  const body = profile.manualMd.trim() || "(empty: onboarding has not captured anything yet)";
  const list = memories.length
    ? `\n\n## What you remember about the user\nCurrent and confirmed. To correct one, call remember with replaces_id; if it's no longer true, retire_memory.\n${memories
        .map(
          (m) =>
            `- ${m.id ? `[${m.id.slice(0, 8)}] ` : ""}${m.kind && m.kind !== "fact" ? `(${m.kind}) ` : ""}${m.text}${m.expiresAt ? ` (until ${m.expiresAt.toISOString().slice(0, 10)})` : ""}${m.evidenceCount && m.evidenceCount > 1 ? ` ×${m.evidenceCount}` : ""}`,
        )
        .join("\n")}`
    : "";
  return `# Manual of Me (what you know about the user)\n${body}${list}`;
}

/** Manual of Me + current confirmed memories (the always-loaded memory). */
export async function memoryBlock(db: DB, profile: Profile, now = new Date()): Promise<string> {
  return manualBlock(profile, await currentMemories(db, now));
}
