// The curated floor fills discovery gaps before or during a session; list only supported commands so the picker does not send phantom prompts.

import type { AvailableCommand, AvailableSubagent } from "./agent-events";

const BUILTIN_COMMANDS: Record<string, AvailableCommand[]> = {
  // Claude's SDK supplies commands, skills and plugins once a session is live.
  claude: [
    {
      name: "init",
      description: "Generate a CLAUDE.md with codebase documentation",
    },
    {
      name: "compact",
      description: "Summarize the conversation to free up context",
    },
    {
      name: "clear",
      description:
        "Start a new session with empty context; previous session stays on disk (reopen the chat to resume)",
    },
    { name: "review", description: "Review a pull request" },
    {
      name: "pr-comments",
      description: "Show comments from a GitHub pull request",
    },
    { name: "agents", description: "Manage custom subagents" },
    { name: "memory", description: "Edit CLAUDE.md memory files" },
    { name: "model", description: "Change the active model" },
    {
      name: "add-dir",
      description: "Give Claude access to an extra directory",
    },
    { name: "context", description: "Visualize current context usage" },
    {
      name: "restart",
      description: "Restart Claude and resume this conversation",
      runsIn: "zeros", // Claude's SDK doesn't offer its own /restart.
    },
    {
      name: "security-review",
      description: "Review changes for vulnerabilities",
    },
    { name: "help", description: "Show available commands" },
  ],

  // Codex runtime discovery finds file prompts and skills, not all CLI built-ins.
  codex: [
    {
      name: "compact",
      description: "Summarize the conversation to preserve context",
    },
    { name: "review", description: "Review the working tree for issues" },
    {
      name: "goal",
      description: "Set or manage a persistent goal for this conversation",
    },
    { name: "model", description: "Open the model picker" },
    { name: "mcp", description: "Show MCP servers in Tools" },
  ],

  // Cursor discovery arrives through available_commands_update.
  cursor: [
    { name: "compact", description: "Summarize the conversation to free up context" },
    {
      name: "plan",
      description: "Switch to Plan mode to design before coding",
    },
    {
      name: "ask",
      description: "Switch to Ask mode for read-only exploration",
    },
    { name: "model", description: "Set or list available models" },
    { name: "new-chat", description: "Start a new chat session" },
    { name: "resume", description: "Resume a previous chat" },
    {
      name: "compress",
      description: "Summarize the conversation to free context",
    },
    { name: "usage", description: "View usage stats" },
    { name: "help", description: "Show help" },
  ],
};

/** Curated entries belong in the Commands tab, never Skills. */
export function getBuiltinCommands(
  agentId: string | null | undefined,
): AvailableCommand[] {
  if (!agentId) return [];
  const list = BUILTIN_COMMANDS[agentId];
  return list ? list.map((c) => ({ ...c, kind: "command" as const })) : [];
}

/** Later sources win by name so runtime discovery takes priority over the curated floor. */
export function mergeCommands(
  ...lists: ReadonlyArray<readonly AvailableCommand[]>
): AvailableCommand[] {
  return mergeCommandLists(lists, (cmd) => cmd.name);
}

/** Codex file prompts and skills may share a slash name. Later entries of the same kind still win. */
export function mergeCodexCommands(
  ...lists: ReadonlyArray<readonly AvailableCommand[]>
): AvailableCommand[] {
  return mergeCommandLists(lists, (cmd) => `${cmd.kind ?? "command"}:${cmd.name}`);
}

function mergeCommandLists(
  lists: ReadonlyArray<readonly AvailableCommand[]>,
  key: (command: AvailableCommand) => string,
): AvailableCommand[] {
  const byKey = new Map<string, AvailableCommand>();
  for (const list of lists) {
    for (const cmd of list) {
      if (!cmd || !cmd.name) continue;
      byKey.set(key(cmd), cmd);
    }
  }
  return Array.from(byKey.values()).sort((a, b) =>
    a.name.localeCompare(b.name) || Number(a.kind === "skill") - Number(b.kind === "skill"),
  );
}

/** A known provider has commands before a session exists. */
export function composerCommandsFor(
  agentId: string | null | undefined,
  discovered: readonly AvailableCommand[] = [],
): AvailableCommand[] {
  const builtins = getBuiltinCommands(agentId);
  if (agentId === "claude" || agentId === "codex" || agentId === "cursor")
    builtins.push({ name: "visualize", kind: "skill", description: "Build interactive charts, diagrams and reports" });
  // Retired native commands are absent from the curated floor. Provider and
  // project discovery can still supply a user-owned skill with the same name.
  const curated = new Map(builtins.map((c) => [c.name, c]));
  // The curated floor fills discovery gaps. A Codex command and skill can
  // coexist only when both were discovered, so the command is a file prompt.
  const discoveredNames = agentId === "codex" ? new Set(discovered.map((c) => c?.name)) : null;
  const merged = discoveredNames
    ? mergeCodexCommands(builtins.filter((c) => !discoveredNames.has(c.name)), discovered)
    : mergeCommands(builtins, discovered);
  return merged.map((c) => {
    const floor = curated.get(c.name);
    const isCodexSkill = agentId === "codex" && c.kind === "skill";
    return floor && !isCodexSkill && slashCommandKind(agentId, c.name) === "inline"
      ? { ...c, description: floor.description }
      : c;
  });
}


/** Claude's SDK lists commands and skills together; the skill names from init
 * or reloadSkills tell them apart. Aliases are dropped for the canonical name. */
export function claudeAvailableCommands(
  commands: readonly unknown[],
  skillNames?: ReadonlySet<string>,
): AvailableCommand[] {
  const out: AvailableCommand[] = [];
  for (const entry of commands) {
    const c = entry as { name?: unknown; description?: unknown; argumentHint?: unknown } | null;
    if (!c || typeof c.name !== "string" || !c.name) continue;
    const cmd: AvailableCommand = {
      name: c.name,
      description: typeof c.description === "string" ? c.description : "",
      kind: skillNames?.has(c.name) ? "skill" : "command",
    };
    const hint = typeof c.argumentHint === "string" ? c.argumentHint.trim() : "";
    if (hint) cmd.input = { hint };
    out.push(cmd);
  }
  return out;
}

/** Claude's SDK lists the agents a session can delegate to, the repository's
 * own included, for the composer's @ menu. */
export function claudeAvailableSubagents(agents: readonly unknown[]): AvailableSubagent[] {
  const out: AvailableSubagent[] = [];
  const seen = new Set<string>();
  for (const entry of agents) {
    const a = entry as { name?: unknown; description?: unknown; model?: unknown } | null;
    if (!a || typeof a.name !== "string" || !a.name.trim() || seen.has(a.name)) continue;
    seen.add(a.name);
    out.push({
      name: a.name,
      description: typeof a.description === "string" ? a.description : "",
      ...(typeof a.model === "string" && a.model ? { model: a.model } : {}),
    });
  }
  return out;
}

export type SlashCommandKind = "inline" | "terminal" | "text";

const CLAUDE_INLINE_ACTIONS = new Set<string>([
  "plan",
  "fast",
  "ultracode",
  "add-dir",
  "compact", // Claude intercepts the literal command.
  "clear", // Archive the current chat instead of wiping its transcript.
]);

/** These commands require an interactive Claude PTY; the picker can fall back to inserting text when no host is available. */
const CLAUDE_TERMINAL_COMMANDS = new Set<string>([
  "mcp",
  "agents",
  "hooks",
  "memory",
  "permissions",
  "plugins",
  "config",
  "doctor",
  "login",
  "logout",
  "terminal-setup",
]);

/** Codex needs thread/compact/start: sending /compact as text does not compact its context. */
const CODEX_INLINE_ACTIONS = new Set<string>(["compact", "goal", "mcp", "model"]);

export function slashCommandKind(
  agentId: string | null | undefined,
  name: string,
): SlashCommandKind {
  const id = (agentId ?? "").toLowerCase();
  if (id.includes("codex") || id.includes("openai")) {
    return CODEX_INLINE_ACTIONS.has(name) ? "inline" : "text";
  }
  if (id.includes("cursor")) return name === "compact" ? "inline" : "text";
  if (!id.includes("claude")) return "text";
  if (CLAUDE_INLINE_ACTIONS.has(name)) return "inline";
  if (CLAUDE_TERMINAL_COMMANDS.has(name)) return "terminal";
  return "text";
}

/** Whether this name is still ours in the offered list. A command or skill the
 * person added under the same name replaces the entry, and then goes to the agent. */
export function zerosRunsCommand(
  commands: readonly AvailableCommand[],
  name: string,
): boolean {
  return commands.some((command) => command.name === name && command.runsIn === "zeros");
}

/** A mis-pick must not clear, compact or restart the chat, so the picker inserts these and Enter runs the bare command. */
const CONFIRM_BY_SEND = new Set<string>(["clear", "compact", "restart"]);

/** Whether picking this command from the slash menu runs it at once. */
export function slashCommandRunsOnPick(name: string): boolean {
  return !CONFIRM_BY_SEND.has(name);
}

/** Do not consume slash prompts with arguments or attachments as inline actions.
 * `offered` is the list the composer shows, for commands only Zeros can run. */
export function bareInlineSlashCommand(
  agentId: string | null | undefined,
  text: string,
  hasAttachments: boolean,
  offered: readonly AvailableCommand[] = [],
): string | null {
  if (hasAttachments) return null;
  const match = text.trim().match(/^\/([A-Za-z0-9_-]+)$/);
  if (!match) return null;
  return slashCommandKind(agentId, match[1]) === "inline" || zerosRunsCommand(offered, match[1])
    ? match[1]
    : null;
}
