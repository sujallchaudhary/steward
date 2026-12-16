import { type DB, createDevice, listTasks, toolCalls, updateProfile } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMcpApp } from "../src/mcp.ts";

let db: DB;
let close: () => Promise<void>;
let app: ReturnType<typeof createMcpApp>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
  app = createMcpApp({ db, log: pino({ level: "silent" }) });
});
afterAll(() => close());

let id = 1;
async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await app.request("/", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }),
  });
  return { status: res.status, body: res.status === 200 ? ((await res.json()) as { result?: Record<string, unknown>; error?: { message: string } }) : null };
}
const init = (token: string) =>
  rpc(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
const toolNames = async (token: string) => {
  const r = await rpc(token, "tools/list");
  return ((r.body?.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
};

describe("MCP endpoint", () => {
  it("rejects bad tokens and non-MCP device tokens", async () => {
    expect((await init("stw_mcp_nopenopenopenopenopenope")).status).toBe(401);
    const { token: macToken } = await createDevice(db, "Mac", "mac");
    expect((await init(macToken)).status).toBe(401);
  });

  it("read-only tokens see only read tools; memory-writing tools are never exposed", async () => {
    const { token } = await createDevice(db, "Claude Desktop", "mcp", "read");
    expect((await init(token)).status).toBe(200);
    const names = await toolNames(token);
    expect(names).toContain("list_tasks");
    expect(names).toContain("recall");
    expect(names).not.toContain("create_task");
    for (const t of ["update_manual", "save_note", "respond_insight", "update_profile"]) expect(names).not.toContain(t);
  });

  it("full tokens can change things, through the same audited tools", async () => {
    const { token } = await createDevice(db, "Claude Code", "mcp", "full");
    const names = await toolNames(token);
    expect(names).toContain("create_task");
    expect(names).not.toContain("save_note");
    const r = await rpc(token, "tools/call", { name: "create_task", arguments: { title: "Review the PR from Claude Code", due: "2026-12-18" } });
    const content = (r.body?.result?.content as Array<{ text: string }>)[0]!.text;
    expect(content).toMatch(/Created: [0-9a-f]{8} · Review the PR from Claude Code/);
    expect((await listTasks(db, { search: "Claude Code" })).length).toBe(1);
    const audit = await db.select().from(toolCalls);
    expect(audit.some((a) => a.tool === "create_task" && a.ok)).toBe(true);

    const bad = await rpc(token, "tools/call", { name: "update_task", arguments: { id: "ffffffff", status: "done" } });
    expect(bad.body?.result?.isError).toBe(true);
  });
});
