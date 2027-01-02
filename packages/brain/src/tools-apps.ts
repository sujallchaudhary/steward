/**
 * Connected apps (Steward as an MCP client): the user's other apps' MCP servers become chat tools
 * named `mcp__<app>__<tool>` (core/services/apps.ts decides which, in a fixed order). The server side
 * (discovery, calls, secrets) is apps/server/src/mcp-client.ts, reached through ToolContext.apps.
 *
 * Every connected tool is usable (the model nod uses):
 *   - directly, as its own tool, for the first `maxTools` (or all, deferred behind tool search);
 *   - and always through two static meta tools: app_tools_search (find any tool, with its input
 *     schema) and app_call (call any tool by app + name), so nothing is out of reach.
 * The agent calls tools without asking the user first; each call goes through `runAppCall`:
 *   - policy "allow" runs; "ask" files an approval; ("off" tools aren't reachable at all);
 *   - policy "auto": a tool the app marks readOnlyHint (not destructiveHint) runs; anything else goes
 *     through the trust check (app-trust.ts), which sees only the user's own words and the proposed
 *     call. Reads and drafts run; changes run only when the user's words asked for them and the
 *     connection's allow_writes is on; otherwise, and whenever the check fails, an approval;
 *   - an approval (kind `mcp_call`) carries the exact tool and arguments; the executor in
 *     apps/server/src/approvals.ts runs it once after the user approves;
 *   - results are the app's text: wrapped with untrusted() and capped (MAX_APP_RESULT_CHARS). They
 *     never feed memories, summaries or the trust check.
 * Tool definitions come from the cached discovery (refreshed on demand / daily, never per request),
 * so the tool list is byte-stable between turns. None of these is ever served over Steward's MCP.
 */
import { type AppToolDef, proposeApproval, shortId, untrusted } from "@steward/core";
import type { BetaToolResultContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages";
import { z } from "zod";
import { type TrustVerdict, failClosed, trustOutcome } from "./app-trust.ts";
import { type ToolContext, defineTool, guard, withAudit } from "./tools.ts";

/** Text kept from one app tool result (~3k tokens). */
export const MAX_APP_RESULT_CHARS = 12_000;
/** Default cap on app tools sent to the model when deferred tools are off. */
export const DEFAULT_MAX_APP_TOOLS = 30;
/** Hard cap even when deferred (every definition is still sent on each request). */
export const MAX_DEFERRED_APP_TOOLS = 200;
/** app_tools_search: results per query, and the schema text kept per result. */
export const APP_SEARCH_RESULTS = 8;
export const APP_SEARCH_SCHEMA_CHARS = 1_500;

export interface ConnectedAppInfo {
  name: string;
  slug: string;
  enabled: boolean;
  status: "untested" | "ok" | "error";
  /** "Run changes I ask for without asking". */
  allowWrites: boolean;
  /** Tools the app offers, and how many have each policy. */
  tools: number;
  policies: { auto: number; allow: number; ask: number; off: number };
  lastError?: string | null;
}

/** How a call was cleared; the server re-checks it against the stored policy before running. */
export type AppCallGrant = { via: "hint" } | { via: "allow" } | { via: "trusted"; kind: TrustVerdict["kind"] };

/** Server-side access to connected apps (apps/server/src/mcp-client.ts). */
export interface AppsAccess {
  /** Every reachable tool (policy not "off") from the cached discovery (no network), in a fixed order. */
  tools: () => Promise<AppToolDef[]>;
  /** Cap on directly loaded app tools when deferred tools are off (dashboard setting). */
  maxTools: () => number;
  /** Run a tool now (re-checked against its policy and `grant`). Returns the app's text. Throws on app errors. */
  callTool: (connectionId: string, tool: string, args: Record<string, unknown>, grant: AppCallGrant) => Promise<string>;
  connections: () => Promise<ConnectedAppInfo[]>;
}

/** A Claude runnable tool defined by JSON Schema (the app's), plus what the AI SDK path needs. */
export interface AppRunnableTool {
  type: "custom";
  name: string;
  description: string;
  input_schema: { type: "object"; [k: string]: unknown };
  defer_loading?: boolean;
  run: (args: Record<string, unknown>) => Promise<string | BetaToolResultContentBlockParam[]>;
  parse: (content: unknown) => Record<string, unknown>;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (cut: the app returned ${s.length} characters)` : s);

function argsPreview(args: Record<string, unknown>): string {
  const s = JSON.stringify(args ?? {}, null, 1);
  return s.length > 900 ? `${s.slice(0, 900)}…\n(arguments shortened here; the full set is stored with the request)` : s;
}

/** The directly loaded app tools: schema small enough, first `cap` in the fixed order. */
export function directAppTools(all: AppToolDef[], cap: number): AppToolDef[] {
  return all.filter((d) => d.direct).slice(0, Math.max(0, cap));
}

async function fileApproval(ctx: ToolContext, d: AppToolDef, args: Record<string, unknown>, why: string): Promise<string> {
  if (!ctx.requestApproval) throw new Error(`Running ${d.tool} in ${d.connection} needs the user's OK, which isn't available here.`);
  const summary = `Run “${d.tool}” in ${d.connection} (connected app)${why ? `. ${why}` : ""}\nWith:\n${argsPreview(args)}`;
  const a = await proposeApproval(
    ctx.db,
    { kind: "mcp_call", summary, payload: { connectionId: d.connectionId, connection: d.connection, tool: d.tool, arguments: args } },
    ctx.now(),
  );
  await ctx.requestApproval(a.id, summary);
  return `Sent the user an approval request (${shortId(a.id)}) to run ${d.tool} in ${d.connection}${why ? ` (${why.replace(/\.$/, "")})` : ""}. Nothing has changed in ${d.connection} yet: it runs when they tap Approve. Tell them it's waiting for their OK; don't ask them again in chat.`;
}

/** One app call, whatever the route (direct tool or app_call): policy, then the trust check. */
export async function runAppCall(ctx: ToolContext, d: AppToolDef, rawArgs: Record<string, unknown> | undefined): Promise<string> {
  const apps = ctx.apps;
  if (!apps) throw new Error("Connected apps aren't available here.");
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  const run = async (grant: Parameters<AppsAccess["callTool"]>[3]) => {
    const text = await apps.callTool(d.connectionId, d.tool, args, grant);
    return untrusted(`${d.connection} via MCP`, clip(text || "(empty result)", MAX_APP_RESULT_CHARS));
  };
  if (d.policy === "allow") return run({ via: "allow" });
  if (d.policy === "ask") return fileApproval(ctx, d, args, "You set this tool to ask first.");
  if (d.readHint) return run({ via: "hint" });
  // The trust check: the user's own words + this call only. Missing checker = fail closed.
  const verdict = ctx.appTrust
    ? await ctx.appTrust({ connectionId: d.connectionId, connection: d.connection, tool: d.tool, description: d.description, args }).catch((err: unknown) => failClosed(String(err)))
    : failClosed("no checker in this context");
  if (trustOutcome(verdict, d.allowWrites) === "run") return run({ via: "trusted", kind: verdict.kind });
  // The reason is model-written from untrusted text: one short line, shown next to the exact call.
  const reason = verdict.reason.replace(/\s+/g, " ").trim().slice(0, 200);
  const why =
    verdict.decision === "run" && verdict.kind === "change"
      ? `${reason.replace(/\.?$/, ".")} Changes in ${d.connection} need your OK (“Run changes I ask for without asking” is off).`
      : reason;
  return fileApproval(ctx, d, args, why.trim());
}

/**
 * The chat's directly loaded app tools, built from the cached discovery. `deferred`: tool search is
 * on (every app tool is deferred, so the cap is only a safety net); otherwise the first `maxTools`.
 * Tools left out stay reachable through app_tools_search + app_call.
 */
export async function connectedAppTools(ctx: ToolContext, opts: { deferred: boolean }): Promise<AppRunnableTool[]> {
  const apps = ctx.apps;
  if (!apps) return [];
  const all = await apps.tools().catch(() => [] as AppToolDef[]);
  const defs = directAppTools(all, opts.deferred ? MAX_DEFERRED_APP_TOOLS : apps.maxTools());
  const tools = defs.map((d): AppRunnableTool => ({
    type: "custom",
    name: d.name,
    description: d.description,
    input_schema: d.inputSchema as AppRunnableTool["input_schema"],
    parse: (content) => (content && typeof content === "object" ? (content as Record<string, unknown>) : {}),
    run: (args) => guard(() => runAppCall(ctx, d, args)),
  }));
  return withAudit(ctx.db, tools, ctx.onToolCall, ctx.onProgress, ctx.background);
}

// ---------- app_tools_search / app_call ----------
const words = (s: string) =>
  s
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);

/** Deterministic keyword ranking over name, app and description (ties keep the fixed order). */
export function searchAppTools(all: AppToolDef[], query: string, app?: string, limit = APP_SEARCH_RESULTS): AppToolDef[] {
  const pool = app ? all.filter((d) => matchesApp(d, app)) : all;
  const terms = [...new Set(words(query))];
  if (!terms.length) return pool.slice(0, limit);
  const scored = pool.map((d, i) => {
    const nameWords = words(d.tool);
    const appWords = words(`${d.connection} ${d.slug}`);
    const desc = d.description.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (nameWords.includes(t)) score += 4;
      else if (nameWords.some((w) => w.startsWith(t) || t.startsWith(w))) score += 2;
      if (appWords.includes(t)) score += 1;
      if (desc.includes(t)) score += 1;
    }
    return { d, i, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map((s) => s.d);
}

const norm = (s: string) => s.trim().toLowerCase();
const matchesApp = (d: AppToolDef, app: string) => {
  const a = norm(app).replace(/^mcp__|__.*$/g, "");
  return a === d.slug || a === norm(d.connection);
};

/** The schema as JSON if it fits, else a one-line-per-field outline (names, types, required, enums). */
export function compactSchema(schema: Record<string, unknown>, max = APP_SEARCH_SCHEMA_CHARS): string {
  const json = JSON.stringify(schema);
  if (json.length <= max) return json;
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const lines = Object.entries(props).map(([name, p]) => {
    const type = Array.isArray(p?.type) ? (p.type as string[]).join("|") : String(p?.type ?? (p?.anyOf || p?.oneOf ? "one of several" : "any"));
    const en = Array.isArray(p?.enum) ? ` one of ${(p.enum as unknown[]).slice(0, 10).map((e) => JSON.stringify(e)).join(", ")}` : "";
    const desc = typeof p?.description === "string" ? ` – ${p.description.replace(/\s+/g, " ").slice(0, 100)}` : "";
    return `  ${name}${required.has(name) ? " (required)" : ""}: ${type}${en}${desc}`;
  });
  const out = `Fields (full schema too long to show):\n${lines.join("\n")}`;
  return out.length > max ? `${out.slice(0, max)}\n  …(more fields)` : out;
}

const POLICY_WORDS: Record<AppToolDef["policy"], string> = { auto: "checked per call", allow: "always allowed", ask: "asks the user first" };

export const APP_TOOLS = ["list_connected_apps", "app_tools_search", "app_call"] as const;

/** Static tools (always in the list, byte-stable): what's connected, find any app tool, call any app tool. */
export function appsTools(ctx: ToolContext) {
  const { apps } = ctx;
  const none = "No connected apps. The user can add one in the dashboard: Connectors → Connected apps.";
  return [
    defineTool({
      name: "list_connected_apps",
      description:
        "List the user's connected apps (other apps' MCP servers such as Notion, Linear or GitHub): status, how many tools each offers and their policies. Their tools are named mcp__<app>__<tool>; any not in your tool list are reachable with app_tools_search + app_call.",
      inputSchema: z.object({}),
      run: () =>
        guard(async () => {
          if (!apps) return none;
          const list = await apps.connections();
          if (!list.length) return none;
          const all = await apps.tools();
          const direct = directAppTools(all, apps.maxTools()).length;
          const lines = list.map((c) => {
            const state = !c.enabled ? "switched off" : c.status === "ok" ? "connected" : c.status === "error" ? `error: ${(c.lastError ?? "unknown").slice(0, 120)}` : "not tested yet";
            const p = c.policies;
            const mix = [p.auto && `${p.auto} checked per call`, p.allow && `${p.allow} always allowed`, p.ask && `${p.ask} ask first`, p.off && `${p.off} off`].filter(Boolean).join(", ");
            return `• ${c.name} (mcp__${c.slug}__…): ${state} · ${c.tools} tool${c.tools === 1 ? "" : "s"}${mix ? ` (${mix})` : ""} · ${c.allowWrites ? "changes the user asks for run without asking" : "changes need the user's OK"}`;
          });
          const reach = all.length > direct ? `\n${direct} of ${all.length} app tools are in your tool list; find the rest with app_tools_search and call them with app_call.` : "";
          return `${lines.join("\n")}${reach}\nCall app tools directly; Steward checks each call against the user's words and asks them itself when needed.`;
        }),
    }),
    defineTool({
      name: "app_tools_search",
      description:
        "Search the tools of the user's connected apps (MCP servers) by keywords, e.g. \"attendance\", \"create issue\". Returns matching tools with their app, description and input schema. Then call one with app_call (or directly as mcp__<app>__<tool> if it's in your tool list).",
      inputSchema: z.object({
        query: z.string().max(200).describe("Keywords for what you want to do"),
        app: z.string().max(80).optional().describe("Only this app (its name or slug)"),
      }),
      run: ({ query, app }) =>
        guard(async () => {
          if (!apps) return none;
          const all = await apps.tools();
          if (!all.length) return "No connected app tools are available (no apps, all switched off, or not tested yet). See list_connected_apps.";
          const hits = searchAppTools(all, query, app);
          if (!hits.length) {
            const appsList = [...new Set(all.map((d) => `${d.connection} (${d.slug})`))].join(", ");
            return `No tools matched “${query}”${app ? ` in ${app}` : ""}. Connected apps: ${appsList}. Try other words, or pass app with an empty query to list an app's tools.`;
          }
          return hits
            .map((d) => `• ${d.slug} / ${d.tool} (${d.name}; ${POLICY_WORDS[d.policy]})\n  ${d.description.replace(/^\[[^\]]*\]\s*/, "").slice(0, 300)}\n  input: ${compactSchema(d.inputSchema)}`)
            .join("\n")
            .concat(`\nCall with app_call {"app": "<slug>", "tool": "<tool>", "input": {…}}.`);
        }),
    }),
    defineTool({
      name: "app_call",
      description:
        "Call any tool of the user's connected apps by app and tool name (find them with app_tools_search). Use it for tools that aren't in your tool list. Don't ask the user to confirm first: Steward checks each call against their words and asks them itself when needed.",
      inputSchema: z.object({
        app: z.string().max(80).describe("The app's slug (or name), as shown by app_tools_search"),
        tool: z.string().max(200).describe("The tool's name in that app (or its mcp__<app>__<tool> name)"),
        input: z.record(z.string(), z.unknown()).optional().describe("The tool's arguments, matching its input schema"),
      }),
      run: ({ app, tool, input }) =>
        guard(async () => {
          if (!apps) return none;
          const all = await apps.tools();
          const t = norm(tool);
          const d =
            all.find((x) => matchesApp(x, app) && (x.tool === tool || norm(x.tool) === t || x.name === tool)) ??
            (tool.startsWith("mcp__") ? all.find((x) => x.name === tool) : undefined);
          if (!d) {
            const inApp = all.filter((x) => matchesApp(x, app));
            if (!inApp.length) throw new Error(`No connected app “${app}”. Connected: ${[...new Set(all.map((x) => x.slug))].join(", ") || "none"}.`);
            const near = searchAppTools(inApp, tool, undefined, 5).map((x) => x.tool);
            throw new Error(`${inApp[0]!.connection} has no tool “${tool}” (or it's switched off).${near.length ? ` Did you mean: ${near.join(", ")}?` : ""}`);
          }
          return runAppCall(ctx, d, input ?? {});
        }),
    }),
  ];
}
