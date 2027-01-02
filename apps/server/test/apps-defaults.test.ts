import { describe, expect, it } from "vitest";
import { RuntimeConfig } from "../src/config.ts";
import { IntegrationStore } from "../src/integrations/store.ts";
import { createTestDb } from "@steward/core/testing";

describe("connected apps defaults", () => {
  it("loads app tools on demand by default (none sent with every message)", async () => {
    const { db, close } = await createTestDb();
    const config = await RuntimeConfig.load(new IntegrationStore(db, "x".repeat(32)), {});
    expect(config.get("apps").maxTools).toBe(0);
    await close();
  });
});
