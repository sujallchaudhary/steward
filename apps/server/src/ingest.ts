/**
 * Device ingest: the Mac agent (activity summaries + health) and iPhone Shortcuts (wake, focus,
 * app open/close). Authenticated per device with revocable bearer tokens, rate limited, validated.
 */
import {
  DEVICE_EVENT_TYPES,
  type DB,
  type Device,
  authenticateDevice,
  ingestBlocks,
  recordDeviceEvent,
  updateDeviceHealth,
} from "@steward/core";
import { Hono } from "hono";
import type { Logger } from "pino";
import { z } from "zod";

export interface IngestDeps {
  db: DB;
  log: Logger;
  now?: () => Date;
  /** Called on a wake signal (e.g. Sleep focus turned off): may start the morning brief early. */
  onWake?: () => Promise<unknown>;
  /** Data changed (live dashboard updates). */
  onChange?: () => void;
}

const Block = z.object({
  start: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
  seconds: z.number().min(0).max(86_400),
  source: z.enum(["mac", "ios"]),
  device: z.string().max(60).optional(),
  app: z.string().max(200).nullable().optional(),
  domain: z.string().max(200).nullable().optional(),
});
const SourceHealth = z.object({
  status: z.enum(["ok", "stale", "error", "missing"]),
  detail: z.string().max(300).optional(),
  lastEventAt: z.string().nullable().optional(),
});
const ActivityBody = z.object({
  blocks: z.array(Block).max(3000),
  health: z.object({ sources: z.record(z.string(), SourceHealth).optional(), agentVersion: z.string().max(40).optional() }).optional(),
});
const EventBody = z.object({
  event: z.enum(DEVICE_EVENT_TYPES),
  app: z.string().max(120).optional(),
  focus: z.string().max(60).optional(),
  at: z.iso.datetime({ offset: true }).optional(),
});

/** Tiny fixed-window limiter per device (guardrail against a runaway Shortcut or agent). */
function limiter(perMinute: number) {
  const hits = new Map<string, { window: number; n: number }>();
  return (key: string, now: number) => {
    const window = Math.floor(now / 60_000);
    const h = hits.get(key);
    if (!h || h.window !== window) {
      hits.set(key, { window, n: 1 });
      return true;
    }
    return ++h.n <= perMinute;
  };
}

export function createIngestApp(deps: IngestDeps) {
  const app = new Hono<{ Variables: { device: Device } }>();
  const now = deps.now ?? (() => new Date());
  const allow = limiter(60);

  app.use("*", async (c, next) => {
    const token = c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const device = await authenticateDevice(deps.db, token, now());
    if (!device || device.kind === "mcp") return c.json({ error: "invalid or revoked device token" }, 401);
    if (!allow(device.id, now().getTime())) return c.json({ error: "rate limited" }, 429);
    c.set("device", device);
    await next();
  });

  app.post("/activity", async (c) => {
    const device = c.get("device");
    if (device.kind !== "mac") return c.json({ error: "only the Mac agent sends activity" }, 403);
    const parsed = ActivityBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
    const result = await ingestBlocks(deps.db, parsed.data.blocks);
    if (parsed.data.health) await updateDeviceHealth(deps.db, device.id, parsed.data.health);
    deps.onChange?.();
    return c.json(result);
  });

  app.post("/event", async (c) => {
    const device = c.get("device");
    const parsed = EventBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
    const e = parsed.data;
    const at = e.at ? new Date(e.at) : now();
    await recordDeviceEvent(deps.db, device.id, { type: e.event, app: e.app, focus: e.focus, at });
    deps.onChange?.();
    const isWake = e.event === "wake" || (e.event === "focus_off" && /sleep/i.test(e.focus ?? ""));
    if (isWake && deps.onWake) {
      void deps.onWake().catch((err) => deps.log.warn({ err }, "wake handler failed"));
    }
    return c.json({ ok: true });
  });

  return app;
}
