import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    fileParallelism: false,
    include: ["tests/e2e/**/*.spec.ts"],
    testTimeout: 30_000,
    hookTimeout: 20_000,
    pool: "forks",
  },
});
