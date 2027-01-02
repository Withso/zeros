import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retryOptions } from "../ci/vitest-options.js";
import { defineConfig } from "vitest/config";

const cacheDir = mkdtempSync(join(tmpdir(), "zeros-native-vite-"));
process.once("exit", () => rmSync(cacheDir, { recursive: true, force: true, maxRetries: 3 }));

export default defineConfig({
  cacheDir,
  test: {
    ...retryOptions,
    include: ["scripts/internal-release/native-relay.test.mjs"],
    cache: false,
    experimental: { fsModuleCache: false },
    maxWorkers: 1,
  },
});
