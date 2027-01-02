/**
 * In-process change notifications → the dashboard's live updates (SSE). Single process, single
 * user, so a plain EventEmitter is enough; topics just tell the UI what to refetch.
 */
import { EventEmitter } from "node:events";
import type { Notifier } from "@steward/brain";
import type { TurnEvent } from "./chat-turns.ts";
import { type DB, appendMessage } from "@steward/core";

export type Topic = "messages" | "matters" | "tasks" | "activity" | "learning" | "plan" | "review" | "models" | "all";

export class EventBus {
  private em = new EventEmitter().setMaxListeners(50);
  emit(...topics: Topic[]): void {
    for (const t of topics.length ? topics : (["all"] as Topic[])) this.em.emit("change", t);
  }
  subscribe(fn: (topic: Topic) => void): () => void {
    this.em.on("change", fn);
    return () => this.em.off("change", fn);
  }
  /** A named live event with data (e.g. `task` progress), written to the SSE stream as is (not coalesced). */
  publish(event: string, data: unknown): void {
    this.em.emit("live", event, data);
  }
  subscribeEvents(fn: (event: string, data: unknown) => void): () => void {
    this.em.on("live", fn);
    return () => this.em.off("live", fn);
  }
  /** Live progress of a dashboard chat turn (chat-turns.ts), sent over SSE as `event: turn`. */
  emitTurn(e: TurnEvent): void {
    this.em.emit("turn", e);
  }
  subscribeTurns(fn: (e: TurnEvent) => void): () => void {
    this.em.on("turn", fn);
    return () => this.em.off("turn", fn);
  }
}

/**
 * Wrap a notifier so every proactive message is also saved to the conversation (the agent sees what
 * it sent when the user replies to a brief or nudge) and the dashboard hears about it.
 */
export function recordingNotifier(inner: Notifier, db: DB, bus?: EventBus): Notifier {
  return {
    async send(text, buttons) {
      const id = await inner.send(text, buttons);
      await appendMessage(db, "assistant", text, id, new Date(), "proactive");
      bus?.emit("messages", "matters");
      return id;
    },
  };
}
