import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["scripts/internal-release/native-relay.test.mjs"],
    cache: false,
    experimental: { fsModuleCache: false },
    maxWorkers: 1,
  },
});
