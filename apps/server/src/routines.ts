/**
 * Learned routines and the picture of you, server side: the evening offers (ride along with the
 * check-out, no model call) and the buttons
 * (`rt:` decide a routine, `pm:` keep a pattern and add it to the Manual of Me).
 */
import type { Button, Notifier } from "@steward/brain";
import {
  type DB,
  type Routine,
  addPatternToManual,
  decideMemory,
  decideRoutine,
  insights,
  listRoutines,
  logNudge,
  nudgeSent,
  resolveMemoryId,
  resolveRoutineId,
  shortId,
} from "@steward/core";
import { eq } from "drizzle-orm";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function routineOffer(r: Routine): { text: string; buttons: Button[][] } {
  const ref = shortId(r.id);
  const steps = r.steps.slice(0, 8).map((s, i) => `${i + 1}. ${clip(s.text, 120)}`).join("\n");
  const text = [
    `🔁 Should I remember this as a routine?`,
    `“${r.name}”${r.whenToUse ? `: ${r.whenToUse}` : ""}`,
    steps,
    r.quote ? `(from what you said: “${clip(r.quote, 140)}”)` : "",
    `Next time I'd follow these steps, still asking before anything that needs your OK.`,
  ]
    .filter(Boolean)
    .join("\n");
  return { text, buttons: [[{ text: "✅ Save routine", data: `rt:${ref}:yes` }, { text: "✖ No thanks", data: `rt:${ref}:no` }]] };
}

/** Routine proposals from the background pass ride along with the evening check-out: ≤1 a day, each asked once. */
export async function offerRoutines(deps: { db: DB; notifier: Notifier }, now: Date, max = 1): Promise<number> {
  let offered = 0;
  for (const r of await listRoutines(deps.db, ["proposed"])) {
    if (offered >= max) break;
    const key = `routine:${r.id}`;
    if ((r.origin !== "detected" && r.origin !== "asked") || (await nudgeSent(deps.db, key))) continue;
    const o = routineOffer(r);
    const id = await deps.notifier.send(o.text, o.buttons);
    await logNudge(deps.db, { type: "routine", key, message: o.text, sentAt: now, telegramMessageId: id });
    offered++;
  }
  return offered;
}

/** Button `rt:<id>:yes|no`. */
export async function routineButton(db: DB, ref: string, action: string, at: Date): Promise<string> {
  try {
    const r = await decideRoutine(db, await resolveRoutineId(db, ref), action === "yes" ? "confirm" : "reject", at);
    return action === "yes" ? `🔁 Saved “${clip(r.name, 50)}”` : "👍 Won't suggest that one again";
  } catch (err) {
    return (err as Error).message.slice(0, 180);
  }
}

/** Button `pm:<id>:manual`: keep a picture-of-you pattern and add it to the Manual of Me. */
export async function patternManualButton(db: DB, ref: string, at: Date): Promise<string> {
  try {
    const id = await resolveMemoryId(db, ref);
    const [m] = await db.select().from(insights).where(eq(insights.id, id));
    if (m?.status === "proposed") await decideMemory(db, id, "confirm", at);
    const r = await addPatternToManual(db, id);
    return r.added ? "📘 Added to your Manual of Me" : "📘 Already in your Manual of Me";
  } catch (err) {
    return (err as Error).message.slice(0, 180);
  }
}

