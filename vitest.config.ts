import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Fixture repo for the sandbox fix-loop allowlist tests.
    env: { SANDBOX_FIX_LOOP_REPOS: "acme/harness" },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
