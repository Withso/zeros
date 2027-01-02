import { retryOptions } from "../../scripts/ci/vitest-options.js";
import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { designEngineVitePlugin } from "./scripts/design-engine.mjs";

export default defineConfig({
  plugins: [designEngineVitePlugin()],
  resolve: {
    alias: {
      "@zeros/protocol": fileURLToPath(new URL("../../packages/protocol/src", import.meta.url)),
      // model-availability.test.ts loads the desktop model catalog, whose renderer imports use this alias.
      "@": fileURLToPath(new URL("../desktop/src", import.meta.url)),
    },
  },
  test: {
    ...retryOptions,
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/__tests__/own-processes.ts"],
    maxWorkers: 1,
    testTimeout: 10_000,
    // A busy computer needs more than the usual second until a fixture answers.
    expect: { poll: { timeout: 8_000 } },
    hookTimeout: 10_000,
    restoreMocks: true,
  },
});
