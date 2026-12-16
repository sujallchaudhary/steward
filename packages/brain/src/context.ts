/**
 * The per-request state snapshot. Sent as a mid-conversation `role: "system"` message right after the
 * newest user message, so the cached prefix (tools + system prompt + Manual of Me) stays stable and the
 * history stays append-only.
 */
import {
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
  learningSessionState,
  listGoals,
  localDate,
  rankedOpenTasks,
  shortId,
  untrusted,
} from "@steward/core";

export async function buildStateSnapshot(db: DB, profile: Profile, now: Date): Promise<string> {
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
