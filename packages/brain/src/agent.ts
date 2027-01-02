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
import { ROUTES, type Route, chatRoute, chatThinking, estimateCostUsd } from "./models.ts";
import type { OnProgress } from "./progress.ts";
import { type AiBackend, type ClaudeClient, aiCostUsd, cachePolicy, extrasFor, modelFor, providerOf, routeModel } from "./provider.ts";
import type { BackgroundRun } from "./background.ts";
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
  /** Background tasks and schedules (tools-tasks.ts): the server's task engine. */
  tasks?: ToolContext["tasks"];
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
  const toolCtx: ToolContext = { db, now, capture: deps.capture, recommend: deps.recommend, requestApproval: deps.requestApproval, semantic: deps.semantic, ops: deps.ops, calendar: deps.calendar, web: deps.web, apps: deps.apps, tasks: deps.tasks, appTrust, onToolCall: trace.tool, onProgress: deps.onProgress };
  const r = await agentLoop(deps, {
    profile,
    history: toHistory(history),
    turnText,
    images,
    state,
    toolCtx,
    route,
    tier: "main",
    usageRoute: "chat",
    maxIterations: 10,
    cache: cachePolicy(client),
    trace,
  });
  // A stopped turn keeps what already ran; only a short "(stopped)" reply is stored.
  if (r.aborted) {
    trace.assistantMessageId = (await appendMessage(db, "assistant", STOPPED_TEXT, undefined, now())).id;
    return { text: STOPPED_TEXT, stopReason: "stopped", costUsd: 0, usage: emptyUsage() };
  }
  const { aborted: _aborted, ...reply } = r;
  trace.assistantMessageId = (await appendMessage(db, "assistant", reply.text, undefined, now())).id;
  return reply;
}

// ---- Background task mode (background.ts; runner: apps/server/src/tasks/agent-runner.ts) ----

/** Model calls a background run may make (the cost cap usually ends it sooner). */
export const TASK_MAX_ITERATIONS = 20;
/** stopReason / text when a run stopped at its cost cap. */
export const COST_LIMIT = "cost_limit";
export const COST_LIMIT_TEXT = "Stopped at its cost limit";
const RAN_OUT_TEXT = "I ran out of steps on that one. Can you break it into smaller requests?";

export interface TaskTurn {
  /** The task's own short context (background.ts `taskBrief`): the run's user turn. No chat history. */
  brief: string;
  /** main = the chat model (so a run reads chat's prompt cache); fast = the selection's fast model. */
  tier: "main" | "fast";
  /** Usage route: `task` (owner-started) or `task_scheduled` (counts as background work). */
  usageRoute: string;
  /** Stop before the next model call once the recorded cost would pass this. */
  maxCostUsd: number;
  /** The trust check's owner words: the task's stored request (+ a schedule's saved instruction). */
  ownerWords: string[];
  background: BackgroundRun;
  /** Scheduled runs rarely find chat's cache warm: 5-minute cache writes (1.25×) instead of 1 h (2×). */
  proactive?: boolean;
  maxIterations?: number;
}

/** The route of a background run: the chat route on the main model, or the same on the fast model. */
export function taskRoute(client: ClaudeClient, chatModel: string | undefined, tier: "main" | "fast"): Route {
  const main = chatRoute(chatModel);
  return tier === "fast" ? { ...main, model: routeModel(client, ROUTES.classify), tier: "fast" } : main;
}

/**
 * One background task run: the chat agent's loop with the task's own context instead of the
 * conversation. Same SYSTEM_PROMPT, memory block and tool definitions as chat (byte-identical, so the
 * tools → system prefix is shared with chat's prompt cache); the brief is the user turn and the state
 * snapshot follows as usual. Nothing is written to the message log (the engine delivers the result).
 * Writes one trace (channel "job", route = the usage route).
 */
export async function respondTask(deps: AgentDeps, task: TaskTurn): Promise<AgentReply & { aborted?: boolean }> {
  const t = startTurnTrace(deps.db, (deps.now ?? (() => new Date()))(), "job", task.usageRoute);
  try {
    return await t.done(await respondTaskTurn(deps, task, t.trace));
  } catch (err) {
    await t.failed(err);
    throw err;
  }
}

async function respondTaskTurn(deps: AgentDeps, task: TaskTurn, trace: TurnTrace): Promise<AgentReply & { aborted?: boolean }> {
  const { db, client } = deps;
  const now = deps.now ?? (() => new Date());
  const at = now();
  const profile = await getProfile(db);
  const budget = deps.dailyBudgetUsd ?? DEFAULT_DAILY_BUDGET_USD;
  const dayStart = localToDate(localDate(at, profile.timezone), "00:00", profile.timezone);
  if ((await spendSince(db, dayStart)) >= budget) {
    return { text: `Today's AI budget ($${budget.toFixed(2)}) is used up.`, stopReason: null, costUsd: 0, usage: emptyUsage(), blocked: "budget" };
  }
  // No automatic retrieval: it would pull chat snippets into a context that must not carry the conversation.
  const state = await buildStateSnapshot(db, profile, at);
  // Permissions are bound to the stored request: no chat history, no assistant proposal.
  const appTrust = deps.apps ? createTrustChecker({ db, client, now, dailyBudgetUsd: budget, userWords: task.ownerWords }) : undefined;
  const toolCtx: ToolContext = {
    db,
    now,
    capture: deps.capture,
    recommend: deps.recommend,
    requestApproval: deps.requestApproval,
    semantic: deps.semantic,
    ops: deps.ops,
    calendar: deps.calendar,
    web: deps.web,
    apps: deps.apps,
    tasks: deps.tasks,
    appTrust,
    background: task.background,
    onToolCall: trace.tool,
    onProgress: deps.onProgress,
  };
  const r = await agentLoop(deps, {
    profile,
    history: [],
    turnText: task.brief,
    images: [],
    state,
    toolCtx,
    route: taskRoute(client, deps.chatModel, task.tier),
    tier: task.tier,
    usageRoute: task.usageRoute,
    maxIterations: task.maxIterations ?? TASK_MAX_ITERATIONS,
    cache: cachePolicy(client, task.proactive ? { ttl: "5m" } : undefined),
    maxCostUsd: task.maxCostUsd,
    trace,
  });
  return r;
}

// ---- The model loop, shared by chat turns and background runs ----

interface LoopInput {
  profile: Awaited<ReturnType<typeof getProfile>>;
  history: BetaMessageParam[];
  turnText: string;
  images: ChatImage[];
  state: string;
  toolCtx: ToolContext;
  route: Route;
  /** Which of the AI SDK backend's models (non-Claude providers). */
  tier: "main" | "fast";
  usageRoute: string;
  maxIterations: number;
  cache: ReturnType<typeof cachePolicy>;
  maxCostUsd?: number;
  trace: TurnTrace;
}

/**
 * The tool loop on either backend. Returns the reply (not stored), or `aborted` when the signal
 * stopped it (with what was spent so far). With `maxCostUsd`, it stops before a further model call
 * once the recorded cost plus an estimate of that call would pass the cap (stopReason COST_LIMIT).
 */
async function agentLoop(deps: AgentDeps, p: LoopInput): Promise<AgentReply & { aborted?: boolean }> {
  const { db, client } = deps;
  const { toolCtx, route, images, trace } = p;
  if (client.ai) {
    trace.model = client.ai.modelIds[p.tier];
    const spent = { costUsd: 0, usage: emptyUsage() };
    const r = await respondWithAiSdk(client.ai, {
      system: `${SYSTEM_PROMPT}\n\n${await memoryBlock(db, p.profile)}`,
      history: p.history as ModelMessage[],
      userText: p.turnText,
      images,
      state: p.state,
      tools: [...buildTools(toolCtx), ...(await connectedAppTools(toolCtx, { deferred: false }))],
      maxTokens: route.maxTokens,
      tier: p.tier,
      maxSteps: p.maxIterations,
      maxCostUsd: p.maxCostUsd,
      spent,
      record: (u) => recordUsage(db, { route: p.usageRoute, ...u }),
      onProgress: deps.onProgress,
      signal: deps.signal,
    }).catch((err: unknown) => {
      if (deps.signal?.aborted) return null;
      if (!images.length || !isImageUnsupportedError(err)) throw err;
      return { text: imagesRejectedText(client), stopReason: null, costUsd: 0, usage: emptyUsage() } satisfies AgentReply;
    });
    return r ?? { text: STOPPED_TEXT, stopReason: "stopped", costUsd: spent.costUsd, usage: spent.usage, aborted: true };
  }
  const cache = p.cache;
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
    max_iterations: p.maxIterations,
    system: [
      { type: "text" as const, text: SYSTEM_PROMPT, cache_control: cache.stable },
      { type: "text" as const, text: await memoryBlock(db, p.profile), cache_control: cache.stable },
    ],
    tools: chatTools([...buildTools(toolCtx), ...appTools] as ReturnType<typeof buildTools>, { deferRare }),
    messages: [
      ...p.history,
      // Next turn this message is replayed as plain text; the marker isn't part of the cached bytes.
      // Photos precede the text in the same turn, so the marker on the final text block covers them.
      { role: "user" as const, content: [...claudeImageBlocks(images), { type: "text" as const, text: p.turnText, cache_control: cache.tail }] },
      { role: "system" as const, content: p.state },
    ],
  };
  const requestOptions = deps.signal ? { signal: deps.signal } : undefined;

  // Each iteration is a separate API request; account for all of them.
  const usage = emptyUsage();
  let costUsd = 0;
  let final: BetaMessage | undefined;
  let capped = false;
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
      route: p.usageRoute,
      model: message.model,
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      costUsd: cost,
    });
  };
  /** Would another call pass the cap? Estimate: this call's output again plus its whole prompt read from cache. */
  const overCap = (message: BetaMessage) => {
    if (p.maxCostUsd === undefined || message.stop_reason !== "tool_use") return false;
    const u = message.usage;
    const prompt = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    const next = estimateCostUsd(message.model, { input_tokens: 0, output_tokens: u.output_tokens, cache_read_input_tokens: prompt }, providerOf(client).kind);
    return costUsd + next > p.maxCostUsd;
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
        const message = await stream.finalMessage();
        await account(message);
        // Leaving the loop ends the runner before it runs this message's tools or calls the model again.
        if (overCap(message)) {
          capped = true;
          break;
        }
      }
    } else {
      for await (const message of client.beta.messages.toolRunner(params, requestOptions)) {
        await account(message);
        if (overCap(message)) {
          capped = true;
          break;
        }
      }
    }
  } catch (err) {
    if (deps.signal?.aborted) return { text: STOPPED_TEXT, stopReason: "stopped", costUsd, usage, aborted: true };
    throw err;
  }

  let text: string;
  if (capped) text = COST_LIMIT_TEXT;
  else if (!final) text = "Sorry, I didn't get a response. Please try again.";
  else if (final.stop_reason === "refusal") text = REFUSAL_TEXT;
  else if (final.stop_reason === "tool_use") text = RAN_OUT_TEXT;
  else text = extractText(final) || "Done.";
  return { text, stopReason: capped ? COST_LIMIT : (final?.stop_reason ?? null), costUsd, usage };
}

type StewardTool = ReturnType<typeof buildTools>[number] | AppRunnableTool;

/**
 * The same agent on a non-Claude provider (AI SDK tool loop): same tools (audit log included),
 * same step cap, usage recorded per step (as each finishes) at the user-entered prices. The state
 * snapshot rides with the newest user turn, since not every provider accepts system messages
 * mid-conversation. With `onProgress` (dashboard) it streams: reasoning (when the model emits it)
 * and text deltas go to the live view, and the final reply, cost and usage come from the same steps
 * as the non-streamed call. `spent` holds what was recorded so far (for a stopped run).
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
    tier: "main" | "fast";
    maxSteps: number;
    maxCostUsd?: number;
    spent: { costUsd: number; usage: AgentReply["usage"] };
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
  const { spent } = p;
  let lastStepUsd = 0;
  let capped = false;
  let recording: Promise<unknown> = Promise.resolve();
  const onStepFinish = (step: StepResult<ToolSet>) => {
    const input = step.usage.inputTokens ?? 0;
    const output = step.usage.outputTokens ?? 0;
    const cacheRead = step.usage.inputTokenDetails?.cacheReadTokens ?? 0;
    const cost = aiCostUsd(ai, p.tier, { input, output, cacheRead });
    spent.usage.input += input;
    spent.usage.output += output;
    spent.usage.cacheRead += cacheRead;
    spent.costUsd += cost;
    lastStepUsd = cost;
    recording = recording.then(() => p.record({ model: ai.modelIds[p.tier], inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: 0, costUsd: cost }));
  };
  // The cost cap: after a tool round, stop when another step like the last would pass it.
  const overCap = ({ steps }: { steps: ReadonlyArray<StepResult<ToolSet>> }) => {
    if (p.maxCostUsd === undefined || steps.at(-1)?.finishReason !== "tool-calls") return false;
    if (spent.costUsd + lastStepUsd <= p.maxCostUsd) return false;
    capped = true;
    return true;
  };
  const call = {
    model: ai.model(p.tier),
    system: p.system,
    messages: [
      ...p.history,
      p.images.length
        ? { role: "user" as const, content: [...aiImageParts(p.images), { type: "text" as const, text: `${p.state}\n\n${p.userText}` }] }
        : { role: "user" as const, content: `${p.state}\n\n${p.userText}` },
    ],
    tools,
    stopWhen: [stepCountIs(p.maxSteps), overCap],
    maxOutputTokens: p.maxTokens,
    onStepFinish,
    ...(p.signal && { abortSignal: p.signal }),
  };

  let result: { steps: ReadonlyArray<StepResult<ToolSet>>; finishReason: string; text: string };
  const progress = p.onProgress;
  try {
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
  } finally {
    await recording;
  }

  const text = capped
    ? COST_LIMIT_TEXT
    : result.finishReason === "tool-calls"
      ? RAN_OUT_TEXT
      : result.finishReason === "content-filter"
        ? REFUSAL_TEXT
        : result.text.trim() || "Done.";
  return { text, stopReason: capped ? COST_LIMIT : result.finishReason, costUsd: spent.costUsd, usage: { ...spent.usage } };
}
