// Leaves Claude's library out of a bundle. What Zeros uses of it comes from npm (engine/host/claude-library.ts).
import { resolve } from "node:path";

export const withoutClaudeLibrary = {
  name: "without-claude-library",
  setup(build) {
    build.onResolve({ filter: /^@anthropic-ai\/claude-agent-sdk$/ }, () => ({ path: resolve("apps/desktop/src/engine/agents/adapters/claude-sdk/library.ts") }));
  },
};
