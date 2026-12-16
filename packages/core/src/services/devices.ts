/** Devices that send data: the Mac agent and iPhone Shortcuts. Each has its own revocable token. */
import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { DB } from "../db/client.ts";
import { type DeviceEventType, type DeviceHealth, type DeviceKind, deviceEvents, devices } from "../db/schema.ts";

export type Device = typeof devices.$inferSelect;
const hash = (t: string) => createHash("sha256").update(t).digest("hex");

/** Create a device; the plaintext token is returned once and only its hash is stored. */
export async function createDevice(
  db: DB,
  name: string,
  kind: DeviceKind,
  scope: Device["scope"] = "full",
): Promise<{ device: Device; token: string }> {
  const token = `stw_${kind}_${randomBytes(24).toString("base64url")}`;
  const [device] = await db.insert(devices).values({ name: name.slice(0, 60), kind, scope, tokenHash: hash(token) }).returning();
  return { device: device!, token };
}

export async function authenticateDevice(db: DB, token: string, now = new Date()): Promise<Device | null> {
  if (!/^stw_(mac|ios|mcp)_[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const [device] = await db
    .select()
    .from(devices)
    .where(and(eq(devices.tokenHash, hash(token)), isNull(devices.revokedAt)));
  if (!device) return null;
  await db.update(devices).set({ lastSeenAt: now }).where(eq(devices.id, device.id));
  return device;
}

export async function updateDeviceHealth(db: DB, id: string, health: DeviceHealth): Promise<void> {
  await db.update(devices).set({ health }).where(eq(devices.id, id));
}

export async function listDevices(db: DB): Promise<Device[]> {
  return db.select().from(devices).where(isNull(devices.revokedAt)).orderBy(asc(devices.createdAt));
}

export async function revokeDevice(db: DB, id: string, now = new Date()): Promise<void> {
  await db.update(devices).set({ revokedAt: now }).where(eq(devices.id, id));
}

export async function recordDeviceEvent(
  db: DB,
  deviceId: string,
  e: { type: DeviceEventType; app?: string | null; focus?: string | null; at: Date },
): Promise<void> {
  await db.insert(deviceEvents).values({
    deviceId,
    type: e.type,
    app: e.app?.slice(0, 120) ?? null,
    focus: e.focus?.slice(0, 60) ?? null,
    at: e.at,
  });
}

/** Is a device's data stale? (Used by the permission health check on the dashboard.) */
export function deviceStatus(d: Pick<Device, "lastSeenAt" | "kind" | "health">, now: Date): "ok" | "stale" | "never" | "degraded" {
  if (!d.lastSeenAt) return "never";
  const ageMin = (now.getTime() - d.lastSeenAt.getTime()) / 60_000;
  // The Mac agent reports every 15 min; iPhone Shortcuts only fire on events, so they're never "stale".
  if (d.kind === "mac" && ageMin > 60) return "stale";
  if (d.kind === "mcp") return "ok";
  if (Object.values(d.health.sources ?? {}).some((s) => s.status === "error" || s.status === "stale")) return "degraded";
  return "ok";
}
