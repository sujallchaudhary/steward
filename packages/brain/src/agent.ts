/**
 * The conversation agent: one user message in, one reply out.
 *
 * Request shape (append-only, cache-friendly):
 *   tools (stable) → system: [SYSTEM_PROMPT ◆1h, Manual of Me ◆1h]
 *   → messages: [...replayed plain-text turns, newest user turn ◆1h, role:"system" state snapshot]
 *   + top-level automatic breakpoint ◆1h (follows the tool loop's growing tail)
 * ◆ = cache breakpoint (4, the maximum; one TTL so the longer-TTL-first rule always holds). On
 * Bedrock the three explicit markers use the default 5-minute TTL and there is no automatic one
 * (see `cachePolicy` in provider.ts).
 * Earlier turns are replayed as plain text only (no thinking blocks), so the history never carries
 * reasoning that could be invalidated by later edits. The replay window starts at a boundary that
 * only jumps every `historyLimit` messages (`historyWindow`), so consecutive turns share a
 * byte-identical prefix; the rolling checkpoint and automatic retrieval in the state snapshot cover
 * what falls out of it.
 *
 * Guardrails here: input length cap, daily spend cap, iteration cap, refusal handling, usage logging.
 * (Per-tool guardrails, audit log included, live in tools.ts.)
 */
import type { BetaMessage, BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages";
import {
  type DB,
  type TraceChannel,
  appendMessage,
  getProfile,
  historyWindow,
  imageNote,
  localDate,
  localToDate,
  recordUsage,
  spendSince,
} from "@steward/core";
import { type ModelMessage, type StepResult, type ToolSet, generateText, jsonSchema, stepCountIs, streamText, tool } from "ai";
import { buildStateSnapshot, memoryBlock } from "./context.ts";
import { type ChatImage, MAX_CHAT_IMAGES, aiImageParts, claudeImageBlocks, photoText } from "./images.ts";
import { chatRoute, chatThinking, estimateCostUsd } from "./models.ts";
import type { OnProgress } from "./progress.ts";
import { type AiBackend, type ClaudeClient, aiCostUsd, cachePolicy, extrasFor, modelFor, providerOf } from "./provider.ts";
import { SYSTEM_PROMPT } from "./prompts.ts";
import { autoRecall } from "./retrieval.ts";
import { createTrustChecker } from "./app-trust.ts";
import { chatTools } from "./tool-search.ts";
import { type AppRunnableTool, connectedAppTools } from "./tools-apps.ts";
import { type ToolContext, buildTools } from "./tools.ts";
import { type TurnTrace, startTurnTrace } from "./trace.ts";
import { describeImages, estimateImagesUsd, imagesRejectedText, isImageUnsupportedError, visionProblem } from "./vision.ts";

export interface AgentDeps {
  db: DB;
  client: ClaudeClient;
  now?: () => Date;
  /** Replay window step: between `historyLimit + 1` and `2 × historyLimit` past messages are replayed. */
  historyLimit?: number;
  /** Hard cap on estimated LLM spend per local day (USD). */
  dailyBudgetUsd?: number;
  capture?: ToolContext["capture"];
  recommend?: ToolContext["recommend"];
  requestApproval?: ToolContext["requestApproval"];
  semantic?: ToolContext["semantic"];
  ops?: ToolContext["ops"];
  calendar?: ToolContext["calendar"];
  /** Web search (Exa) and page reading (Firecrawl) for the web tools, when connected. */
  web?: ToolContext["web"];
  /** Chat model on Claude providers (dashboard "Chat model", read per turn). Absent = ROUTES.chat. */
  chatModel?: string;
  /** Defer rarely used tools behind tool search (dashboard toggle; applied on the Claude API only). */
  deferTools?: boolean;
  /** Connected apps' MCP servers (tools-apps.ts): their tools follow Steward's own, in a fixed order. */
  apps?: ToolContext["apps"];
  /**
   * Live progress for the dashboard (progress.ts): tool steps, the thinking summary and the reply as it
   * streams. Present = the model call streams. Display only: nothing it carries is stored or replayed.
   */
  onProgress?: OnProgress;
  /** Stops the turn (dashboard "Stop"). What already ran stays done; the reply becomes `STOPPED_TEXT`. */
  signal?: AbortSignal;
}

export interface AgentReply {
  text: string;
  stopReason: string | null;
  costUsd: number;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Set when a guardrail stopped the request before calling the model. */
  blocked?: "too_long" | "budget";
  /** The turn's trace (for 👍/👎 feedback). */
  traceId?: string;
}

export const MAX_INPUT_CHARS = 8_000;
export const DEFAULT_DAILY_BUDGET_USD = 2;
const REFUSAL_TEXT = "I can't help with that one. Anything else I can do?";
/** The stored reply of a turn the user stopped (nothing partial is kept). */
export const STOPPED_TEXT = "(stopped)";

export function extractText(message: BetaMessage): string {
  return message.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("\n")
    .trim();
}

/** Plain-text history as API messages; drops a leading assistant turn (first message must be user). */
/**
 * The API needs a user turn first. Messages Steward sent before the first user message in the window
 * (a weekly review, a brief, a nudge the user is now answering) are kept, folded into one leading
 * user turn as quoted context, instead of being dropped. Deterministic, so the cached prefix holds.
 */
export function toHistory(rows: Array<{ role: "user" | "assistant"; content: string }>): BetaMessageParam[] {
  const out: BetaMessageParam[] = rows.map((r) => ({ role: r.role, content: r.content }));
  const lead: string[] = [];
  while (out[0] && out[0].role !== "user") lead.push(String(out.shift()!.content));
  if (lead.length) out.unshift({ role: "user", content: `[Earlier messages from Steward, for context]\n\n${lead.join("\n\n")}` });
  return out;
}

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

export interface RespondMeta {
  telegramMessageId?: number;
  /** Where the turn came from (recorded on its trace). */
  channel?: TraceChannel;
  /** Photos for this turn only (vision.ts): never stored; `userText` is their caption. */
  images?: ChatImage[];
}

// ---- Tracing hook (trace.ts): one `traces` row per turn, however it ends. Keep it separate from the turn logic. ----
export async function respond(deps: AgentDeps, userText: string, meta: RespondMeta = {}): Promise<AgentReply> {
  const t = startTurnTrace(deps.db, (deps.now ?? (() => new Date()))(), meta.channel);
  try {
    return await t.done(await respondTurn(deps, userText, meta, t.trace));
  } catch (err) {
    await t.failed(err);
    throw err;
  }
}

async function respondTurn(deps: AgentDeps, userText: string, meta: RespondMeta, trace: TurnTrace): Promise<AgentReply> {
  const { db, client } = deps;
  const now = deps.now ?? (() => new Date());
  const at = now();
  const profile = await getProfile(db);

  // Guardrail: input size.
  if (userText.length > MAX_INPUT_CHARS) {
    return {
      text: `That message is too long for me (${userText.length} chars, max ${MAX_INPUT_CHARS}). Could you send the key part, or share it as a link?`,
      stopReason: null,
      costUsd: 0,
      usage: emptyUsage(),
      blocked: "too_long",
    };
  }

  // ---- Photos (vision.ts): this turn only, never stored ----
  const images = (meta.images ?? []).slice(0, MAX_CHAT_IMAGES);
  const route = chatRoute(deps.chatModel);

  // Guardrail: daily spend cap (local day). Photos count up front (they're billed as input tokens).
  const budget = deps.dailyBudgetUsd ?? DEFAULT_DAILY_BUDGET_USD;
  const dayStart = localToDate(localDate(at, profile.timezone), "00:00", profile.timezone);
  const imageUsd = images.length ? estimateImagesUsd(client, route, images) : 0;
  if ((await spendSince(db, dayStart)) + imageUsd >= budget) {
    return {
      text: `I've hit today's AI budget ($${budget.toFixed(2)}), so I'm pausing smart replies until tomorrow. Shortcuts like /tasks, /focus and /break still work.`,
      stopReason: null,
      costUsd: 0,
      usage: emptyUsage(),
      blocked: "budget",
    };
  }

  // A provider that can't take these photos: keep the caption, say so plainly (no silent degrade).
  const noVision = visionProblem(client, images);
  if (noVision) {
    trace.userMessageId = (await appendMessage(db, "user", photoText(userText, images.length), meta.telegramMessageId, at)).id;
    trace.assistantMessageId = (await appendMessage(db, "assistant", noVision, undefined, now())).id;
    return { text: noVision, stopReason: null, costUsd: 0, usage: emptyUsage() };
  }

  const history = await historyWindow(db, deps.historyLimit ?? 20);
  // The photo description (fast model) runs alongside retrieval; it is stored as `[photo: …]`.
  const describing = describeImages({ db, client, now, dailyBudgetUsd: budget }, images, userText);
  // Automatic retrieval (code only) runs before the new turn is stored, so it can't find itself;
  // anything already in the replayed window is excluded.
  const recalled = await autoRecall(
    { db, now: at, tz: profile.timezone, semantic: deps.semantic, replayedFromId: history[0]?.id },
    userText,
  ).catch(() => "");
  const turnText = images.length ? photoText(userText, images.length) : userText;
  const described = images.length ? await describing : null;
  const stored = described ? `${turnText}\n${imageNote(described)}` : turnText;
  trace.userMessageId = (await appendMessage(db, "user", stored, meta.telegramMessageId, at)).id;
  const state = await buildStateSnapshot(db, profile, at, { recalled });

  // Connected apps' trust check (app-trust.ts): the user's own words, plus the assistant's last message only as
  // context for a short "yes, do it"; never tool output.
  const appTrust = deps.apps
    ? createTrustChecker({
        db,
        client,
        now,
        dailyBudgetUsd: budget,
        userWords: [...history.filter((m) => m.role === "user").map((m) => m.content), turnText],
        proposal: history.at(-1)?.role === "assistant" ? history.at(-1)!.content : undefined,
      })
    : undefined;
  const toolCtx = { db, now, capture: deps.capture, recommend: deps.recommend, requestApproval: deps.requestApproval, semantic: deps.semantic, ops: deps.ops, calendar: deps.calendar, web: deps.web, apps: deps.apps, appTrust, onToolCall: trace.tool, onProgress: deps.onProgress };
  // A stopped turn keeps what already ran; only a short "(stopped)" reply is stored.
  const stopped = async (): Promise<AgentReply> => {
    trace.assistantMessageId = (await appendMessage(db, "assistant", STOPPED_TEXT, undefined, now())).id;
    return { text: STOPPED_TEXT, stopReason: "stopped", costUsd: 0, usage: emptyUsage() };
  };
  if (client.ai) {
    trace.model = client.ai.modelIds.main;
    const r = await respondWithAiSdk(client.ai, {
      system: `${SYSTEM_PROMPT}\n\n${await memoryBlock(db, profile)}`,
      history: toHistory(history) as ModelMessage[],
      userText: turnText,
      images,
      state,
      tools: [...buildTools(toolCtx), ...(await connectedAppTools(toolCtx, { deferred: false }))],
      maxTokens: route.maxTokens,
      record: (u) => recordUsage(db, { route: "chat", ...u }),
      onProgress: deps.onProgress,
      signal: deps.signal,
    }).catch((err: unknown) => {
      if (deps.signal?.aborted) return null;
      if (!images.length || !isImageUnsupportedError(err)) throw err;
      return { text: imagesRejectedText(client), stopReason: null, costUsd: 0, usage: emptyUsage() } satisfies AgentReply;
    });
    if (!r) return stopped();
    trace.assistantMessageId = (await appendMessage(db, "assistant", r.text, undefined, now())).id;
    return r;
  }
  const cache = cachePolicy(client);
  const deferRare = Boolean(deps.deferTools) && providerOf(client).toolSearch === true;
  // Connected apps' tools go after Steward's own (and before the tool search tool), from the cached discovery.
  const appTools = await connectedAppTools(toolCtx, { deferred: deferRare });
  const model = modelFor(client, route.model);
  const thinking = chatThinking(model);
  const params = {
    model,
    max_tokens: route.maxTokens,
    // Sent on every chat turn (not only streamed ones): a thinking-settings change would invalidate the messages cache.
    ...(thinking && { thinking }),
    output_config: { effort: route.effort },
    ...extrasFor(client, route.model),
    ...(cache.auto && { cache_control: cache.auto }),
    max_iterations: 10,
    system: [
      { type: "text" as const, text: SYSTEM_PROMPT, cache_control: cache.stable },
      { type: "text" as const, text: await memoryBlock(db, profile), cache_control: cache.stable },
    ],
    tools: chatTools([...buildTools(toolCtx), ...appTools] as ReturnType<typeof buildTools>, { deferRare }),
    messages: [
      ...toHistory(history),
      // Next turn this message is replayed as plain text; the marker isn't part of the cached bytes.
      // Photos precede the text in the same turn, so the marker on the final text block covers them.
      { role: "user" as const, content: [...claudeImageBlocks(images), { type: "text" as const, text: turnText, cache_control: cache.tail }] },
      { role: "system" as const, content: state },
    ],
  };
  const requestOptions = deps.signal ? { signal: deps.signal } : undefined;

  // Each iteration is a separate API request; account for all of them.
  const usage = emptyUsage();
  let costUsd = 0;
  let final: BetaMessage | undefined;
  const account = async (message: BetaMessage) => {
    final = message;
    trace.model = message.model;
    const u = message.usage;
    usage.input += u.input_tokens;
    usage.output += u.output_tokens;
    usage.cacheRead += u.cache_read_input_tokens ?? 0;
    usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
    const cost = estimateCostUsd(message.model, u, providerOf(client).kind);
    costUsd += cost;
    await recordUsage(db, {
      route: "chat",
      model: message.model,
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      costUsd: cost,
    });
  };
  try {
    const progress = deps.onProgress;
    if (progress) {
      // Streamed (dashboard): thinking summaries and text go to the live view as they arrive. The final
      // messages, and so the stored reply, cost and trace, are exactly what the non-streamed loop sees.
      let wroteText = false;
      for await (const stream of client.beta.messages.toolRunner({ ...params, stream: true }, requestOptions)) {
        let firstInTurn = true;
        stream.on("thinking", (delta) => void (delta && progress({ kind: "thinking", delta })));
        stream.on("text", (delta) => {
          if (!delta) return;
          if (firstInTurn && wroteText) progress({ kind: "text", delta: "\n\n" }); // text from an earlier tool round
          firstInTurn = false;
          wroteText = true;
          progress({ kind: "text", delta });
        });
        await account(await stream.finalMessage());
      }
    } else {
      for await (const message of client.beta.messages.toolRunner(params, requestOptions)) await account(message);
    }
  } catch (err) {
    if (deps.signal?.aborted) return stopped();
    throw err;
  }

  let text: string;
  if (!final) text = "Sorry, I didn't get a response. Please try again.";
  else if (final.stop_reason === "refusal") text = REFUSAL_TEXT;
  else if (final.stop_reason === "tool_use") text = "I ran out of steps on that one. Can you break it into smaller requests?";
  else text = extractText(final) || "Done.";

  trace.assistantMessageId = (await appendMessage(db, "assistant", text, undefined, now())).id;
  return { text, stopReason: final?.stop_reason ?? null, costUsd, usage };
}

type StewardTool = ReturnType<typeof buildTools>[number] | AppRunnableTool;

/**
 * The same agent on a non-Claude provider (AI SDK tool loop): same tools (audit log included),
 * same 10-step cap, usage recorded per step at the user-entered prices. The state snapshot rides
 * with the newest user turn, since not every provider accepts system messages mid-conversation.
 * With `onProgress` (dashboard) it streams: reasoning (when the model emits it) and text deltas go to
 * the live view, and the final reply, cost and usage come from the same steps as the non-streamed call.
 */
async function respondWithAiSdk(
  ai: AiBackend,
  p: {
    system: string;
    history: ModelMessage[];
    userText: string;
    images: ChatImage[];
    state: string;
    tools: StewardTool[];
    maxTokens: number;
    record: (u: { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number }) => Promise<void>;
    onProgress?: OnProgress;
    signal?: AbortSignal;
  },
): Promise<AgentReply> {
  const tools = Object.fromEntries(
    p.tools.map((t) => [
      t.name,
      tool({
        description: (t as { description?: string }).description ?? t.name,
        // Connected apps' tools carry the app's JSON Schema instead of a zod schema.
        inputSchema: "zodSchema" in t ? t.zodSchema : jsonSchema(t.input_schema as Parameters<typeof jsonSchema>[0]),
        // Tool errors go back to the model as text so it can recover (as with the Claude tool runner).
        execute: async (input: unknown) => {
          try {
            return String(await (t.run as (i: unknown) => unknown)(input));
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        },
      }),
    ]),
  );
  const call = {
    model: ai.model("main"),
    system: p.system,
    messages: [
      ...p.history,
      p.images.length
        ? { role: "user" as const, content: [...aiImageParts(p.images), { type: "text" as const, text: `${p.state}\n\n${p.userText}` }] }
        : { role: "user" as const, content: `${p.state}\n\n${p.userText}` },
    ],
    tools,
    stopWhen: stepCountIs(10),
    maxOutputTokens: p.maxTokens,
    ...(p.signal && { abortSignal: p.signal }),
  };

  let result: { steps: ReadonlyArray<StepResult<ToolSet>>; finishReason: string; text: string };
  const progress = p.onProgress;
  if (progress) {
    const r = streamText(call);
    let wroteText = false;
    let firstInStep = true;
    for await (const part of r.fullStream) {
      if (part.type === "start-step") firstInStep = true;
      else if (part.type === "reasoning-delta" && part.text) progress({ kind: "thinking", delta: part.text });
      else if (part.type === "text-delta" && part.text) {
        if (firstInStep && wroteText) progress({ kind: "text", delta: "\n\n" }); // text from an earlier tool round
        firstInStep = false;
        wroteText = true;
        progress({ kind: "text", delta: part.text });
      } else if (part.type === "error") throw part.error;
      else if (part.type === "abort") throw new Error("aborted");
    }
    result = { steps: await r.steps, finishReason: await r.finishReason, text: await r.text };
  } else {
    result = await generateText(call);
  }

  const usage = emptyUsage();
  let costUsd = 0;
  for (const step of result.steps) {
    const input = step.usage.inputTokens ?? 0;
    const output = step.usage.outputTokens ?? 0;
    const cacheRead = step.usage.inputTokenDetails?.cacheReadTokens ?? 0;
    const cost = aiCostUsd(ai, "main", { input, output, cacheRead });
    usage.input += input;
    usage.output += output;
    usage.cacheRead += cacheRead;
    costUsd += cost;
    await p.record({ model: ai.modelIds.main, inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: 0, costUsd: cost });
  }
  const text =
    result.finishReason === "tool-calls"
      ? "I ran out of steps on that one. Can you break it into smaller requests?"
      : result.finishReason === "content-filter"
        ? REFUSAL_TEXT
        : result.text.trim() || "Done.";
  return { text, stopReason: result.finishReason, costUsd, usage };
}
