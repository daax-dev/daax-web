import { defineConfig } from "vitest/config";
import path from "path";

/**
 * Tests that run against a built container image (#539). Kept out of the default
 * `bun run test` because they need Docker and an image named by the caller.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/image/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 90_000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./"),
    },
  },
});
