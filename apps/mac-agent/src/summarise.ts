/**
 * Pure functions that turn raw events into privacy-preserving 15-minute totals.
 * What leaves the Mac per block: slot start/end, app name or iOS bundle id, web domain, seconds.
 * Never window titles, never URLs/paths, never incognito tabs.
 */
import type { AwEvent } from "./aw.ts";

export const SLOT_MS = 15 * 60_000;
export const BROWSERS = new Set([
  "Safari", "Google Chrome", "Brave Browser", "Arc", "Firefox", "Microsoft Edge", "Vivaldi", "Opera", "Chromium", "Orion", "Zen", "Zen Browser", "Dia",
]);

export interface Block {
  start: string;
  end: string;
  seconds: number;
  source: "mac" | "ios";
  device: string;
  app: string | null;
  domain: string | null;
}

export interface Redaction {
  apps: string[];
  domains: string[];
}

const slotOf = (t: number) => t - (t % SLOT_MS);

/** Split [start, start+duration) across 15-minute slots. */
export function splitIntoSlots(startMs: number, seconds: number): Array<{ slot: number; seconds: number }> {
  const out: Array<{ slot: number; seconds: number }> = [];
  let t = startMs;
  const end = startMs + seconds * 1000;
  while (t < end) {
    const slot = slotOf(t);
    const next = Math.min(end, slot + SLOT_MS);
    out.push({ slot, seconds: (next - t) / 1000 });
    t = next;
  }
  return out;
}

export function domainOf(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null; // chrome://, file:// etc.
    return u.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function isRedacted(value: string | null, list: string[], kind: "app" | "domain"): boolean {
  if (!value) return false;
  const v = value.toLowerCase();
  return list.some((r) => {
    const x = r.toLowerCase();
    return kind === "domain" ? v === x || v.endsWith(`.${x}`) : v === x;
  });
}

/**
 * Mac: window events (app) + web events (domain) → blocks. Browser time inside a slot is split
 * across the domains seen in that slot, proportionally; unknown browsing stays app-level.
 */
export function summariseMac(windows: AwEvent[], web: AwEvent[], device: string, redact: Redaction): Block[] {
  const appSecs = new Map<number, Map<string, number>>();
  const domSecs = new Map<number, Map<string, number>>();
  const add = (m: Map<number, Map<string, number>>, slot: number, key: string, s: number) => {
    const inner = m.get(slot) ?? new Map<string, number>();
    inner.set(key, (inner.get(key) ?? 0) + s);
    m.set(slot, inner);
  };
  for (const e of windows) {
    const app = typeof e.data.app === "string" ? e.data.app : "unknown";
    const name = isRedacted(app, redact.apps, "app") ? "redacted" : app;
    for (const p of splitIntoSlots(Date.parse(e.timestamp), e.duration)) add(appSecs, p.slot, name, p.seconds);
  }
  for (const e of web) {
    // Private/incognito tabs never become domains.
    const domain = e.data.incognito === true ? "redacted" : domainOf(e.data.url);
    if (!domain) continue;
    const name = isRedacted(domain, redact.domains, "domain") ? "redacted" : domain;
    for (const p of splitIntoSlots(Date.parse(e.timestamp), e.duration)) add(domSecs, p.slot, name, p.seconds);
  }

  const blocks: Block[] = [];
  for (const [slot, apps] of appSecs) {
    const browsers = [...apps.entries()].filter(([a]) => BROWSERS.has(a));
    const browserTotal = browsers.reduce((s, [, v]) => s + v, 0);
    const mainBrowser = browsers.sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const doms = domSecs.get(slot);
    const domTotal = doms ? [...doms.values()].reduce((s, v) => s + v, 0) : 0;
    const base = { start: new Date(slot).toISOString(), end: new Date(slot + SLOT_MS).toISOString(), source: "mac" as const, device };
    for (const [app, secs] of apps) {
      if (BROWSERS.has(app) && doms && domTotal > 0) continue; // emitted per domain below
      blocks.push({ ...base, app, domain: null, seconds: Math.round(secs) });
    }
    if (mainBrowser && doms && domTotal > 0) {
      for (const [domain, w] of doms) {
        blocks.push({ ...base, app: mainBrowser, domain, seconds: Math.round((browserTotal * w) / domTotal) });
      }
    }
  }
  return blocks.filter((b) => b.seconds >= 10).sort((a, b) => a.start.localeCompare(b.start));
}

/** iPhone (Screen Time sessions from the screentime tool) → blocks. */
export function summariseScreenTime(
  sessions: Array<{ startedAt: string; seconds: number; bundleId: string; device: string }>,
  redact: Redaction,
): Block[] {
  const acc = new Map<string, Block>();
  for (const s of sessions) {
    const app = isRedacted(s.bundleId, redact.apps, "app") ? "redacted" : s.bundleId;
    for (const p of splitIntoSlots(Date.parse(s.startedAt), s.seconds)) {
      const key = `${s.device}|${p.slot}|${app}`;
      const b = acc.get(key) ?? {
        start: new Date(p.slot).toISOString(),
        end: new Date(p.slot + SLOT_MS).toISOString(),
        seconds: 0,
        source: "ios" as const,
        device: s.device,
        app,
        domain: null,
      };
      b.seconds += p.seconds;
      acc.set(key, b);
    }
  }
  return [...acc.values()].map((b) => ({ ...b, seconds: Math.round(b.seconds) })).filter((b) => b.seconds >= 10);
}
