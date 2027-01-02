import { fileURLToPath } from "node:url";
import type { TestUserConfig } from "vitest/config";

// Replays forward CI, but never GITHUB_ACTIONS. Explicit CLI reporters
// replace the entire list and must include this reporter themselves.
export const retryOptions = process.env.GITHUB_ACTIONS === "true" ? {
  retry: 1,
  reporters: [
    "default",
    ["github-actions", { jobSummary: { enabled: false } }],
    fileURLToPath(new URL("./vitest-retries.mjs", import.meta.url)),
  ],
} satisfies TestUserConfig : {};
