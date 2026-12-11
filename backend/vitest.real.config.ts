import { defineConfig } from "vitest/config";

// Opt-in suite: ONLY the slow real-model tests (`npm run test:real`).
// Standalone on purpose: mergeConfig would concatenate include/exclude with the default config.
export default defineConfig({
  test: {
    include: ["tests/**/*.real.test.ts"],
    globalSetup: ["./tests/globalSetup.ts"],
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
