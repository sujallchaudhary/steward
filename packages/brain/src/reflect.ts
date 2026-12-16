/**
 * Memory reflection: a background pass over the user's new messages that suggests durable
 * memories ("prefers calls after 4pm") the conversation didn't explicitly save.
 *
 * Guardrails (after nod's reflection, but suggestions wait for the user's OK instead of saving):
 *  - only the user's own messages are read, and each suggestion must quote one of them verbatim
 *  - sensitive suggestions (health, money, relationships…) are dropped unless the user said "remember"
 *  - secrets never pass (`remember` refuses them)
 *  - a cursor makes each message count once; very recent messages wait (the chat may continue)
 *  - it runs on the cheap model inside the background allowance
 */
import {
  MEMORY_KINDS,
  currentMemories,
  getCursor,
  getProfile,
  localDate,
  localToDate,
  pendingMemories,
  quoteIsFromUser,
  remember,
  setCursor,
  spendSince,
  userMessagesAfter,
} from "@steward/core";
import { z } from "zod";
import { type LlmDeps, structured } from "./llm.ts";
import { ROUTES, worstCaseUsd } from "./models.ts";
import { PROACTIVE_ROUTES } from "./observer.ts";

export const REFLECTION_CURSOR = "memory-reflection";
const SETTLE_MS = 10 * 60_000;
const BATCH = 40;

const ReflectionSchema = z.object({
  memories: z
    .array(
      z.object({
        text: z.string().describe('One short third-person sentence, e.g. "Prefers calls after 4pm"'),
        kind: z.enum(MEMORY_KINDS),
        message_id: z.number().int().describe("The id of the user message it comes from"),
        quote: z.string().describe("A short verbatim quote from that message"),
        replaces_id: z.string().nullable().describe("8-char id of a current memory this corrects, else null"),
        until: z.string().nullable().describe("YYYY-MM-DD when it stops being true (plans, temporary facts), else null"),
        sensitive: z.boolean().describe("Health, finances, relationships, beliefs or other private matters"),
        explicit: z.boolean().describe('The user explicitly asked to remember it ("remember that…")'),
      }),
    )
    .max(8),
});

const SYSTEM = `You maintain a personal assistant's memory of its single user. From the user's numbered messages, propose durable things worth remembering: stable facts about them, preferences, people in their life (name + relationship), routines, and upcoming plans with dates.

Rules:
- Only what the user said about themselves or their life. Never infer from tone; never include passing moods, one-off requests or task details (tasks are tracked elsewhere).
- Skip anything already in the current memories. If a message contradicts a current memory, propose the corrected version with replaces_id.
- Every proposal must quote the user's message verbatim (a short exact substring) and give its message_id.
- Mark sensitive=true for health, finances, relationships, beliefs and similar private matters.
- Plans and temporary facts get an "until" date (the user's local date) when one is clear.
- Usually there is nothing worth remembering: an empty list is the normal answer. At most 8.`;

export interface ReflectionResult {
  read: number;
  proposed: number;
  skipped?: "nothing_new" | "allowance";
}

/** Read new user messages since the cursor and file suggestions for the user to confirm. */
export async function reflectOnMemory(
  deps: LlmDeps & { proactiveBudgetUsd?: number },
  now = (deps.now ?? (() => new Date()))(),
): Promise<ReflectionResult> {
  const { db } = deps;
  const cursor = await getCursor(db, REFLECTION_CURSOR);
  const batch = await userMessagesAfter(db, cursor, { before: new Date(now.getTime() - SETTLE_MS), limit: BATCH });
  if (!batch.length) return { read: 0, proposed: 0, skipped: "nothing_new" };

  const profile = await getProfile(db);
  const dayStart = localToDate(localDate(now, profile.timezone), "00:00", profile.timezone);
  const text = batch.map((m) => `[${m.id}] ${m.content.slice(0, 1500)}`).join("\n");
  if ((await spendSince(db, dayStart, PROACTIVE_ROUTES)) + worstCaseUsd(ROUTES.classify, Math.ceil(text.length / 3) + 2_000) > (deps.proactiveBudgetUsd ?? 0.5)) {
    return { read: 0, proposed: 0, skipped: "allowance" }; // try again later; the cursor doesn't move
  }

  const [current, pending] = await Promise.all([currentMemories(db, now), pendingMemories(db)]);
  const known = [...current, ...pending].map((m) => `[${m.id.slice(0, 8)}] (${m.kind}) ${m.text}`).join("\n") || "(none yet)";
  const out = await structured(deps, {
    route: ROUTES.classify,
    routeName: "memory_reflect",
    system: SYSTEM,
    user: `Today is ${localDate(now, profile.timezone)}.\n\nCurrent memories:\n${known}\n\nUser messages:\n${text}`,
    schema: ReflectionSchema,
  });

  let proposed = 0;
  for (const p of out.memories) {
    const msg = batch.find((m) => Number(m.id) === p.message_id);
    if (!msg || !quoteIsFromUser(p.quote, [msg.content])) continue; // must be the user's own words
    if (p.sensitive && !p.explicit) continue;
    const replaces = p.replaces_id ? current.find((m) => m.id.startsWith(p.replaces_id!.toLowerCase()))?.id : undefined;
    try {
      const r = await remember(
        db,
        {
          text: p.text,
          kind: p.kind,
          source: "reflection",
          quote: p.quote,
          sourceMessageIds: [Number(msg.id)],
          replaces,
          expiresAt: p.until && /^\d{4}-\d{2}-\d{2}$/.test(p.until) ? localToDate(p.until, "23:59", profile.timezone) : null,
        },
        now,
      );
      if (r.outcome === "proposed") proposed++;
    } catch {
      // secret-shaped or invalid: skip this one, keep the rest
    }
  }
  await setCursor(db, REFLECTION_CURSOR, Number(batch.at(-1)!.id));
  return { read: batch.length, proposed };
}
