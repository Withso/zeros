// IPC commands: agent custom commands for a repository that has no session yet.
// Create's "/" menu lists the same file-based commands a started chat finds
// (`.claude/commands`, `.cursor/commands`, `~/.codex/prompts`, …).

import path from "node:path";
import { discoverCommands } from "../../../src/engine/agents/adapters/shared/discovery";
import type { CommandHandler } from "../router";

export const agentCommandsList: CommandHandler = (args) => {
  const a = (args ?? {}) as { cwd?: unknown; agentId?: unknown };
  // No repository chosen yet means built-ins only, never home-only commands.
  if (typeof a.cwd !== "string" || !path.isAbsolute(a.cwd)) return [];
  if (typeof a.agentId !== "string" || !a.agentId) return [];
  return discoverCommands({ agentId: a.agentId, cwd: a.cwd });
};
