/**
 * Connected apps (Steward as an MCP client): the user's other apps' MCP servers become chat tools
 * named `mcp__<app>__<tool>` (core/services/apps.ts decides which, in a fixed order). The server side
 * (discovery, calls, secrets) is apps/server/src/mcp-client.ts, reached through ToolContext.apps.
 *
 *   - read tools run directly; their output is the app's text, so it's wrapped with untrusted() and
 *     capped (MAX_APP_RESULT_CHARS). It never feeds memories or summaries (those read chat text only);
 *   - every other tool only files an approval (kind `mcp_call`) with the exact tool and arguments;
 *     the executor in apps/server/src/approvals.ts runs it once after the user approves;
 *   - tool definitions come from the cached discovery (refreshed on demand / daily, never per
 *     request), so the tool list is byte-stable between turns;
 *   - with deferred tools on they're all deferred (not in CORE_TOOLS); otherwise at most `maxTools`.
 * None of these, nor list_connected_apps, is ever served over Steward's own MCP server.
 */
import { type AppToolDef, proposeApproval, shortId, untrusted } from "@steward/core";
import type { BetaToolResultContentBlockParam } from "@anthropic-ai/sdk/resources/beta/messages";
import { z } from "zod";
import { type ToolContext, defineTool, guard, withAudit } from "./tools.ts";

/** Text kept from one app tool result (~3k tokens). */
export const MAX_APP_RESULT_CHARS = 12_000;
/** Default cap on app tools sent to the model when deferred tools are off. */
export const DEFAULT_MAX_APP_TOOLS = 30;
/** Hard cap even when deferred (every definition is still sent on each request). */
export const MAX_DEFERRED_APP_TOOLS = 200;

export interface ConnectedAppInfo {
  name: string;
  slug: string;
  enabled: boolean;
  status: "untested" | "ok" | "error";
  allowWrites: boolean;
  readTools: number;
  writeTools: number;
  lastError?: string | null;
}

/** Server-side access to connected apps (apps/server/src/mcp-client.ts). */
export interface AppsAccess {
  /** Exposed tools from the cached discovery (no network), in a fixed order. */
  tools: () => Promise<AppToolDef[]>;
  /** Cap on app tools when deferred tools are off (dashboard setting). */
  maxTools: () => number;
  /** Run a read tool now. Returns the app's text (the caller wraps it). Throws on app errors. */
  callRead: (connectionId: string, tool: string, args: Record<string, unknown>) => Promise<string>;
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

/**
 * The chat's app tools, built from the cached discovery. `deferred`: tool search is on (every app
 * tool is deferred, so the cap is only a safety net); otherwise the first `maxTools` in order.
 */
export async function connectedAppTools(ctx: ToolContext, opts: { deferred: boolean }): Promise<AppRunnableTool[]> {
  const apps = ctx.apps;
  if (!apps) return [];
  const all = await apps.tools().catch(() => [] as AppToolDef[]);
  const cap = opts.deferred ? MAX_DEFERRED_APP_TOOLS : Math.max(0, apps.maxTools());
  const defs = all.slice(0, cap);
  const tools = defs.map((d): AppRunnableTool => ({
    type: "custom",
    name: d.name,
    description: d.description,
    input_schema: d.inputSchema as AppRunnableTool["input_schema"],
    parse: (content) => (content && typeof content === "object" ? (content as Record<string, unknown>) : {}),
    run: (args) =>
      guard(async () => {
        if (d.access === "read") {
          const text = await apps.callRead(d.connectionId, d.tool, args ?? {});
          return untrusted(`${d.connection} via MCP`, clip(text || "(empty result)", MAX_APP_RESULT_CHARS));
        }
        if (!ctx.requestApproval) throw new Error("Changes in connected apps need the user's approval, which isn't available here.");
        const summary = `Run “${d.tool}” in ${d.connection} (connected app) with:\n${argsPreview(args ?? {})}`;
        const a = await proposeApproval(
          ctx.db,
          { kind: "mcp_call", summary, payload: { connectionId: d.connectionId, connection: d.connection, tool: d.tool, arguments: args ?? {} } },
          ctx.now(),
        );
        await ctx.requestApproval(a.id, summary);
        return `Approval requested (${shortId(a.id)}) to run ${d.tool} in ${d.connection}. Nothing has changed in ${d.connection} yet: it runs only when the user taps Approve.`;
      }),
  }));
  return withAudit(ctx.db, tools, ctx.onToolCall);
}

export const APP_TOOLS = ["list_connected_apps"] as const;

/** Static tool (always in the list): what's connected, so the agent knows what it can reach. */
export function appsTools({ apps }: Pick<ToolContext, "apps">) {
  return [
    defineTool({
      name: "list_connected_apps",
      description:
        "List the user's connected apps (other apps' MCP servers such as Notion, Linear or GitHub): status and how many read and write tools each offers. Their tools are named mcp__<app>__<tool>; writes need the user's approval.",
      inputSchema: z.object({}),
      run: () =>
        guard(async () => {
          if (!apps) return "No connected apps. The user can add one in the dashboard: Connectors → Connected apps.";
          const list = await apps.connections();
          if (!list.length) return "No connected apps yet. The user can add one in the dashboard: Connectors → Connected apps.";
          const exposed = (await apps.tools()).length;
          const cap = apps.maxTools();
          const lines = list.map(
            (c) =>
              `• ${c.name} (mcp__${c.slug}__…): ${!c.enabled ? "switched off" : c.status === "ok" ? "connected" : c.status === "error" ? `error: ${(c.lastError ?? "unknown").slice(0, 120)}` : "not tested yet"} · ${c.readTools} read tool${c.readTools === 1 ? "" : "s"}${c.allowWrites ? ` · ${c.writeTools} write tool${c.writeTools === 1 ? "" : "s"} (need approval)` : " · writes off"}`,
          );
          const note = exposed > cap ? `\n${exposed} app tools are available but only the first ${cap} are loaded in chat (dashboard setting, or turn on deferred tools).` : "";
          return `${lines.join("\n")}${note}`;
        }),
    }),
  ];
}

