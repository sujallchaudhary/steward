/**
 * MCP endpoint: lets Claude Code / Claude Desktop use Steward's own typed tools.
 *
 *   claude mcp add --transport http steward https://<your-steward>/mcp --header "Authorization: Bearer stw_mcp_…"
 *
 * Stateless Streamable HTTP (a fresh MCP server per request). Revocable per-client tokens with a
 * scope: "read" exposes only read tools; "full" adds writes. Memory-writing tools are never exposed
 * (see NOT_FOR_MCP). Every call goes through the same audit log as the Telegram agent.
 */
import { NOT_FOR_MCP, type OpsContext, READ_ONLY_TOOLS, type ToolContext, buildTools } from "@steward/brain";
import { type DB, authenticateDevice, isAppToolName } from "@steward/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import type { ZodObject } from "zod";
import type { Logger } from "pino";

export interface McpDeps {
  db: DB;
  log: Logger;
  now?: () => Date;
  capture?: ToolContext["capture"];
  recommend?: ToolContext["recommend"];
  /** Read-only server info (usage caps, connector health). Never the acting ops callbacks. */
  ops?: Pick<OpsContext, "limits" | "connections">;
  onChange?: () => void;
}

/** What MCP needs from each Steward tool (the same objects the Claude agent uses). */
interface ExposedTool {
  name: string;
  description?: string;
  zodSchema: ZodObject;
  run: (input: unknown) => Promise<unknown>;
}
type Register = (name: string, config: { description?: string; inputSchema: ZodObject; annotations: Record<string, boolean> }, cb: (args: unknown) => Promise<CallToolResult>) => void;

export function createMcpApp(deps: McpDeps) {
  const app = new Hono();
  const now = deps.now ?? (() => new Date());
  const hits = new Map<string, { window: number; n: number }>();

  app.all("/", async (c) => {
    const token = c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const device = await authenticateDevice(deps.db, token, now());
    if (!device || device.kind !== "mcp") return c.json({ error: "invalid or revoked MCP token" }, 401);
    const window = Math.floor(now().getTime() / 60_000);
    const h = hits.get(device.id);
    if (!h || h.window !== window) hits.set(device.id, { window, n: 1 });
    else if (++h.n > 120) return c.json({ error: "rate limited" }, 429);

    const ctx: ToolContext = { db: deps.db, now, capture: device.scope === "full" ? deps.capture : undefined, recommend: device.scope === "full" ? deps.recommend : undefined, ops: { limits: deps.ops?.limits, connections: deps.ops?.connections } };
    const server = new McpServer(
      { name: "steward", version: "1.0.0" },
      { instructions: "Steward is the user's personal chief of staff: tasks, promises, goals, today's plan, learning queue, notes and time tracking. Use absolute dates. Tools return compact text with 8-char ids." },
    );
    const register = server.registerTool.bind(server) as unknown as Register;
    for (const t of buildTools(ctx) as unknown as ExposedTool[]) {
      if (NOT_FOR_MCP.has(t.name) || isAppToolName(t.name)) continue; // connected apps' tools: owner's chat only
      const readOnly = READ_ONLY_TOOLS.has(t.name);
      if (device.scope === "read" && !readOnly) continue;
      register(
        t.name,
        { description: t.description, inputSchema: t.zodSchema, annotations: { readOnlyHint: readOnly, destructiveHint: false } },
        async (args: unknown) => {
          try {
            const text = String(await t.run(args));
            if (!readOnly) deps.onChange?.();
            return { content: [{ type: "text" as const, text }] };
          } catch (err) {
            return { content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }], isError: true };
          }
        },
      );
    }
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
  return app;
}
