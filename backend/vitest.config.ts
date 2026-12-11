import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Real-model tests are slow; they run only via `npm run test:real` (the Stop hook runs `npm test`).
    exclude: ["tests/**/*.real.test.ts", "node_modules/**"],
    globalSetup: ["./tests/globalSetup.ts"],
    // Tests share one Postgres database; run files one at a time.
    fileParallelism: false,
    testTimeout: 15_000,
    hookTimeout: 30_000,
  },
});
