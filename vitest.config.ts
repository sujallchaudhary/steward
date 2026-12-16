import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "evals/test/**/*.test.ts"],
    testTimeout: 30_000,
    // Each file starts its own in-process Postgres (PGlite); under parallel load that setup can take a while.
    hookTimeout: 60_000,
  },
});
