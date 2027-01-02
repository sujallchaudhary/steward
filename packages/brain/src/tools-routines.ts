/**
 * Learned routines in chat (core/services/routines.ts) and the picture-of-you "Add to Manual of Me"
 * step. list_routines/get_routine are read-only; proposing, editing, archiving and the manual step
 * stay off MCP (classified in tools.ts). A routine is a guide the agent follows with its normal tools:
 * it never grants a permission, skips an approval or replaces a user_quote.
 */
import {
  type Routine,
  addPatternToManual,
  archiveRoutine,
  decideRoutine,
  getRoutine,
  listRoutines,
  proposeRoutine,
  quoteIsFromUser,
  recordRoutineFetch,
  shortId,
  toolSignature,
  updateRoutine,
} from "@steward/core";
import { z } from "zod";
import { overlapsUntrusted } from "./background.ts";
import { type ToolContext, defineTool, guard, ownerMessages, quoteRefusal, quoteSources } from "./tools.ts";

const stepSchema = z.object({
  text: z.string().min(2).max(240),
  tool: z.string().max(60).optional().describe("Tool this step usually uses"),
  args_hint: z.string().max(160).optional(),
});

export const fmtRoutine = (r: Routine) =>
  `${shortId(r.id)} · ${r.name}${r.whenToUse ? ` · ${r.whenToUse}` : ""} · ${r.status}${r.status === "active" ? ` · used ${r.timesUsed}×` : ""}`;

export const fmtRoutineSteps = (r: Routine) =>
  r.steps.map((s, i) => `${i + 1}. ${s.text}${s.tool ? ` [${s.tool}]` : ""}${s.argsHint ? ` (${s.argsHint})` : ""}`).join("\n");

async function userQuote(ctx: Pick<ToolContext, "db" | "background">, quote: string): Promise<number[]> {
  const userMsgs = await ownerMessages(ctx);
  // Guardrail: routines change what the agent does later, so only on the user's own words (in a background run: the task's request).
  if (!quoteIsFromUser(quote, userMsgs.map((m) => m.content))) {
    throw quoteRefusal(ctx, "user_quote", "user_quote must be a verbatim quote from one of the user's recent messages. Ask the user if unsure.");
  }
  return quoteSources(userMsgs, quote);
}

export function routineTools(ctx: Pick<ToolContext, "db" | "now" | "background">) {
  const { db, now, background } = ctx;
  return [
    defineTool({
      name: "list_routines",
      description: "The user's learned routines: active ones (with how often used) and proposals waiting for their OK. include_archived adds retired and rejected ones.",
      inputSchema: z.object({ include_archived: z.boolean().optional() }),
      run: (i) =>
        guard(async () => {
          const rows = await listRoutines(db, i.include_archived ? ["proposed", "active", "archived"] : ["proposed", "active"]);
          return rows.length ? rows.map((r) => `• ${fmtRoutine(r)}`).join("\n") : "No routines yet.";
        }),
    }),

    defineTool({
      name: "get_routine",
      description:
        "The steps of one of the user's routines (ids in the state snapshot). Use when a request matches an active routine, then follow the steps with your normal tools. The steps are a guide: approvals, user_quote checks and confirmations still apply.",
      inputSchema: z.object({ id: z.string() }),
      run: (i) =>
        guard(async () => {
          const r = await getRoutine(db, i.id);
          if (r.status === "active") await recordRoutineFetch(db, r.id, now());
          const head = r.status === "active" ? `Routine ${fmtRoutine(r)}` : `Routine ${fmtRoutine(r)} (not active: only describe it; don't follow it until the user confirms)`;
          return `${head}\nSteps:\n${fmtRoutineSteps(r)}\nFollow these with your normal tools; they grant no permissions (approvals, quotes and confirmations still apply). Adapt to today's details and ask if something doesn't fit.`;
        }),
    }),

    defineTool({
      name: "save_routine",
      description:
        'Propose a routine when the user asks you to remember how to do something ("remember how to do this", "save this as my invoice routine"). Write the steps from what they asked for and the tools you used, generic enough to reuse. It waits for the user\'s OK (they confirm in chat via update_routine activate=true, or on the Memory page).',
      inputSchema: z.object({
        name: z.string().min(3).max(80),
        when_to_use: z.string().max(200).describe("One line: when this applies"),
        triggers: z.array(z.string().max(80)).max(5).optional().describe("Short phrases the user uses for it"),
        steps: z.array(stepSchema).min(1).max(12),
        user_quote: z.string().min(3).describe("Verbatim words from the user's own recent message asking to save it"),
      }),
      run: (i) =>
        guard(async () => {
          // A background task (owner decision) saves it active without a quote, tagged with the task.
          const sourceMessageIds = background ? [] : await userQuote(ctx, i.user_quote);
          const tools = i.steps.map((s) => s.tool).filter((t): t is string => Boolean(t));
          const steps = i.steps.map((s) => ({ text: s.text, tool: s.tool, argsHint: s.args_hint }));
          const r = await proposeRoutine(
            db,
            {
              name: i.name,
              whenToUse: i.when_to_use,
              triggers: i.triggers,
              steps,
              origin: background ? "task" : "chat",
              signature: new Set(tools).size >= 2 ? toolSignature(tools) : null,
              quote: background ? null : i.user_quote,
              sourceMessageIds,
              ...(background && {
                agentTaskId: background.taskId,
                fromUntrusted: overlapsUntrusted([i.name, i.when_to_use, ...steps.map((s) => `${s.text} ${s.argsHint ?? ""}`)].join(" "), background.seen),
              }),
            },
            now(),
          );
          if (background && r.outcome !== "duplicate") {
            background.saved.routines++;
            return `Saved routine ${fmtRoutine(r.routine)} (active; saved by this task, the owner can archive it on the Memory page)\nSteps:\n${fmtRoutineSteps(r.routine)}`;
          }
          if (r.outcome === "duplicate") return `A routine like this already exists: ${fmtRoutine(r.routine)}. Use update_routine to change it.`;
          return `Proposed routine ${fmtRoutine(r.routine)}\nSteps:\n${fmtRoutineSteps(r.routine)}\nShow the user the steps and ask if it's right; it becomes active only when they confirm (update_routine activate=true with their words).`;
        }),
    }),

    defineTool({
      name: "update_routine",
      description:
        "Change a routine (name, when to use, triggers, steps) or confirm a proposed one (activate=true) when the user says so. Needs their own words as user_quote.",
      inputSchema: z.object({
        id: z.string(),
        name: z.string().min(3).max(80).optional(),
        when_to_use: z.string().max(200).optional(),
        triggers: z.array(z.string().max(80)).max(5).optional(),
        steps: z.array(stepSchema).min(1).max(12).optional(),
        activate: z.boolean().optional().describe("true = the user confirmed a proposed routine"),
        user_quote: z.string().min(2).describe("Verbatim words from the user's own recent message asking for this"),
      }),
      run: (i) =>
        guard(async () => {
          await userQuote(ctx, i.user_quote);
          let r = await getRoutine(db, i.id);
          if (i.name !== undefined || i.when_to_use !== undefined || i.triggers !== undefined || i.steps !== undefined) {
            r = await updateRoutine(
              db,
              r.id,
              {
                name: i.name,
                whenToUse: i.when_to_use,
                triggers: i.triggers,
                steps: i.steps?.map((s) => ({ text: s.text, tool: s.tool, argsHint: s.args_hint })),
              },
              now(),
            );
          }
          if (i.activate && r.status === "proposed") r = await decideRoutine(db, r.id, "confirm", now());
          return `Routine ${fmtRoutine(r)}\nSteps:\n${fmtRoutineSteps(r)}`;
        }),
    }),

    defineTool({
      name: "archive_routine",
      description: "Retire a routine the user no longer wants, or turn down a proposed one. It moves to the archive (never deleted) and won't be proposed again.",
      inputSchema: z.object({ id: z.string() }),
      run: (i) =>
        guard(async () => {
          const r = await archiveRoutine(db, i.id, now());
          return `Archived routine "${r.name}"${r.archivedReason === "rejected" ? " (turned down; it won't be proposed again)" : ""}.`;
        }),
    }),

    defineTool({
      name: "pattern_to_manual",
      description:
        'Add a confirmed pattern about the user (from the weekly "picture of you", see list_insights) to the Manual of Me. Only when the user asks; needs their words as user_quote.',
      inputSchema: z.object({ id: z.string(), user_quote: z.string().min(2) }),
      run: (i) =>
        guard(async () => {
          await userQuote(ctx, i.user_quote);
          const r = await addPatternToManual(db, i.id);
          return r.added ? `Added to the Manual of Me: "${r.text}".` : `"${r.text}" is already in the Manual of Me.`;
        }),
    }),
  ];
}

