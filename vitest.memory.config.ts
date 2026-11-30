import { defineConfig } from "vitest/config";

// Memory checks run in Node: the Workers test runtime reports no memory use.
export default defineConfig({
  test: { include: ["test/memory/**/*.test.mjs"], environment: "node", pool: "forks", testTimeout: 60_000 },
});
