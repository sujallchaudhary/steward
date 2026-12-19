/**
 * Shared single-call helper for pipelines (rituals, decisions): structured output, refusal fallback,
 * usage accounting and the daily budget check live here so every caller gets them for free.
 */
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { type DB, getProfile, localDate, localToDate, recordUsage, spendSince } from "@steward/core";
import type { z } from "zod";
import { Output, generateText } from "ai";
import { type ChatImage, aiImageParts, claudeImageBlocks } from "./images.ts";
import { ROUTES, type Route, estimateCostUsd } from "./models.ts";
import { type ClaudeClient, aiCostUsd, extrasFor, modelFor, providerOf, routeModel, tierOf } from "./provider.ts";

export interface LlmDeps {
  db: DB;
  client: ClaudeClient;
  now?: () => Date;
  dailyBudgetUsd?: number;
}

export const DEFAULT_DAILY_BUDGET = 2;

/** Remaining estimated budget for the user's local day (USD). */
export async function budgetLeft(db: DB, now: Date, budgetUsd = DEFAULT_DAILY_BUDGET): Promise<number> {
  const tz = (await getProfile(db)).timezone;
  const start = localToDate(localDate(now, tz), "00:00", tz);
  return budgetUsd - (await spendSince(db, start));
}

export class BudgetExceededError extends Error {}

/**
 * One structured call. Throws BudgetExceededError when today's budget is spent (callers fall back
 * to deterministic output), and a plain Error on refusal / unparseable output.
 */
export async function structured<S extends z.ZodType>(
  deps: LlmDeps,
  /** `images` (optional) go before the user text in the same turn. */
  opts: { route: Route; routeName: string; system: string; user: string; schema: S; images?: ChatImage[] },
): Promise<z.infer<S>> {
  const now = deps.now ?? (() => new Date());
  if ((await budgetLeft(deps.db, now(), deps.dailyBudgetUsd)) <= 0) throw new BudgetExceededError("daily LLM budget spent");

  // Any other provider: the AI SDK, with the same budget check and usage accounting.
  const ai = deps.client.ai;
  if (ai) {
    const tier = tierOf(opts.route);
    const r = await generateText({
      model: ai.model(tier),
      system: opts.system,
      ...(opts.images?.length
        ? { messages: [{ role: "user" as const, content: [...aiImageParts(opts.images), { type: "text" as const, text: opts.user }] }] }
        : { prompt: opts.user }),
      output: Output.object({ schema: opts.schema }),
      maxOutputTokens: opts.route.maxTokens,
    });
    const input = r.totalUsage.inputTokens ?? 0;
    const output = r.totalUsage.outputTokens ?? 0;
    const cacheRead = r.totalUsage.inputTokenDetails?.cacheReadTokens ?? 0;
    await recordUsage(deps.db, {
      route: opts.routeName,
      model: ai.modelIds[tier],
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: 0,
      costUsd: aiCostUsd(ai, tier, { input, output, cacheRead }),
    });
    if (r.output == null) throw new Error(`no structured output (finish=${r.finishReason})`);
    return r.output as z.infer<S>;
  }

  const model = routeModel(deps.client, opts.route);
  const res = await deps.client.beta.messages.parse({
    model: modelFor(deps.client, model),
    max_tokens: opts.route.maxTokens,
    output_config: { effort: opts.route.effort, format: betaZodOutputFormat(opts.schema) },
    ...extrasFor(deps.client, model),
    system: [{ type: "text", text: opts.system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: opts.images?.length ? [...claudeImageBlocks(opts.images), { type: "text", text: opts.user }] : opts.user }],
  });

  await recordUsage(deps.db, {
    route: opts.routeName,
    model: res.model,
    inputTokens: res.usage.input_tokens,
    outputTokens: res.usage.output_tokens,
    cacheReadTokens: res.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: res.usage.cache_creation_input_tokens ?? 0,
    costUsd: estimateCostUsd(res.model, res.usage, providerOf(deps.client).kind),
  });

  if (res.stop_reason === "refusal") throw new Error("model declined");
  if (res.parsed_output == null) throw new Error(`no structured output (stop_reason=${res.stop_reason})`);
  return res.parsed_output as z.infer<S>;
}

/** One tiny real request, for the dashboard's "Test connection" button. Returns a short description. */
export async function testConnection(client: ClaudeClient): Promise<string> {
  const started = Date.now();
  if (client.ai) {
    const r = await generateText({ model: client.ai.model("fast"), prompt: "Reply with: ok", maxOutputTokens: 16 });
    return `${providerOf(client).label} answered in ${Date.now() - started} ms${r.text ? ` ("${r.text.trim().slice(0, 20)}")` : ""}.`;
  }
  const r = await client.beta.messages.create({
    model: modelFor(client, routeModel(client, ROUTES.classify)),
    max_tokens: 16,
    output_config: { effort: "low" },
    messages: [{ role: "user", content: "Reply with: ok" }],
  });
  return `${providerOf(client).label} answered in ${Date.now() - started} ms (${r.model}).`;
}
