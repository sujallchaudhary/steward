/** AES-256-GCM for connector credentials at rest, keyed from APP_SECRET. */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const keyFrom = (secret: string, purpose: string) => createHash("sha256").update(`${purpose}:${secret}`).digest();

export function encryptJson(secret: string, value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(secret, "enc"), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

export function decryptJson<T>(secret: string, blob: string): T {
  const [v, iv, tag, data] = blob.split(".");
  if (v !== "v1" || !iv || !tag || !data) throw new Error("unrecognised credential blob");
  const decipher = createDecipheriv("aes-256-gcm", keyFrom(secret, "enc"), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  const out = Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]);
  return JSON.parse(out.toString("utf8")) as T;
}

/** Stateless signed value with expiry (OAuth `state`, etc.). */
export function sign(secret: string, payload: string, ttlMs: number, now = Date.now()): string {
  const body = `${payload}.${now + ttlMs}`;
  const mac = createHmac("sha256", keyFrom(secret, "sig")).update(body).digest("base64url");
  return `${Buffer.from(body).toString("base64url")}.${mac}`;
}

export function verify(secret: string, token: string, now = Date.now()): string | null {
  const [b64, mac] = token.split(".");
  if (!b64 || !mac) return null;
  const body = Buffer.from(b64, "base64url").toString("utf8");
  const expected = createHmac("sha256", keyFrom(secret, "sig")).update(body).digest("base64url");
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const dot = body.lastIndexOf(".");
  if (Number(body.slice(dot + 1)) < now) return null;
  return body.slice(0, dot);
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const randomToken = () => randomBytes(32).toString("base64url");
