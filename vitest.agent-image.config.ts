import { defineConfig } from "vitest/config";
import path from "path";

/**
 * Tests that run against the pinned agent image (#473). Kept out of the default
 * `bun run test` because they need Docker and pull a large image.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/agent-image/**/*.test.ts"],
    testTimeout: 60_000,
    // Covers the first pull of the image.
    hookTimeout: 900_000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./"),
    },
  },
});
