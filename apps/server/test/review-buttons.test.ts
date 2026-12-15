import { type DB, getProfile, listInsights, proposeInsight, saveWeeklyPlan, updateProfile, weeklyPlanFor } from "@steward/core";
import { createTestDb } from "@steward/core/testing";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBot } from "../src/bot.ts";

let db: DB;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await updateProfile(db, { timezone: "Asia/Kolkata" });
});
afterAll(() => close());

function bot() {
  const b = createBot({
    token: "123456:TEST-TOKEN-xxxxxxxxxxxxxxxxxxxx",
    allowedChatId: 7,
    db,
    log: pino({ level: "silent" }),
    botInfo: { id: 1, is_bot: true, first_name: "S", username: "s_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false, can_manage_bots: false } as never,
    onText: async () => "ok",
  });
  b.api.config.use(async () => ({ ok: true, result: true }) as never);
  return b;
}
let n = 1;
const press = (data: string) => ({
  update_id: n++,
  callback_query: { id: String(n), chat_instance: "c", data, from: { id: 7, is_bot: false, first_name: "U" }, message: { message_id: 9, date: 0, chat: { id: 7, type: "private" as const, first_name: "U" }, text: "x" } },
});

describe("weekly review buttons", () => {
  it("accepts proposed priorities, confirms insights and mutes nudge types", async () => {
    await saveWeeklyPlan(db, "2026-12-21", { priorities: [{ title: "Ship Phase 4" }], accepted: false });
    const i = await proposeInsight(db, { text: "Drift peaks at 22:00" });
    const b = bot();
    await b.handleUpdate(press("w:2026-12-21:accept"));
    await b.handleUpdate(press(`i:${i.id.slice(0, 8)}:yes`));
    await b.handleUpdate(press("u:free_gap:mute"));
    expect((await weeklyPlanFor(db, "2026-12-21"))?.accepted).toBe(true);
    expect((await listInsights(db, ["confirmed"])).map((x) => x.text)).toEqual(["Drift peaks at 22:00"]);
    expect((await getProfile(db)).settings.mutedNudgeTypes).toEqual(["free_gap"]);
  });
});
