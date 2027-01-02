import {
  LOCAL_COMMANDS,
  formatLocalLink,
  parseLocalLink,
  type LocalCommand,
  type LocalLinkScheme,
} from "@zeros/protocol/local-orchestration";
import type {
  AgentToolMessage,
  LocalMessageChatRef,
} from "@zeros/protocol/agent-messages";
import {
  displayCommand,
  literalCommandWords,
  literalStdinHeredoc,
} from "./tool-command";
import { workspaceOperationLabels } from "./workspace-operation-labels";
import { toolRecord } from "./native-tool-presentation";

const LABELS: Record<LocalCommand, readonly [string, string]> = {
  whoami: ["Identity checked", "Checking identity"],
  models: workspaceOperationLabels["model.list"],
  "repo.list": workspaceOperationLabels["repository.list"],
  "drive.list": ["Drive files listed", "Listing Drive files"],
  "drive.search": ["Drive searched", "Searching Drive"],
  "drive.get": ["Drive file fetched", "Fetching Drive file"],
  "drive.save": ["Drive file saved", "Saving Drive file"],
  "drive.add": ["Drive text added", "Adding Drive text"],
  "drive.undo": ["Drive recovery", "Checking deleted files"],
  "drive.delete": ["File moved to bin", "Moving file to bin"],
  "drive.history": ["File history checked", "Checking file history"],
  "drive.restore": ["Drive file restored", "Restoring Drive file"],
  "drive.status": ["Drive status checked", "Checking Drive status"],
  "workspace.list": workspaceOperationLabels["workspace.list"],
  "workspace.status": workspaceOperationLabels["workspace.get"],
  "workspace.create": workspaceOperationLabels["workspace.create"],
  "workspace.rename": workspaceOperationLabels["workspace.rename"],
  "workspace.set-status": ["Workspace status set", "Setting workspace status"],
  "workspace.archive": workspaceOperationLabels["workspace.archive"],
  "chat.list": workspaceOperationLabels["session.list"],
  "chat.search": ["Chats searched", "Searching chats"],
  "chat.create": workspaceOperationLabels["session.create"],
  "chat.status": workspaceOperationLabels["session.status"],
  "chat.wait": workspaceOperationLabels["session.wait"],
  "chat.messages": workspaceOperationLabels["message.list"],
  "chat.cancel": workspaceOperationLabels["session.cancel"],
  "chat.follow": workspaceOperationLabels["events.subscribe"],
  "chat.unfollow": ["Unfollowed chat", "Unfollowing chat"],
  "message.send": workspaceOperationLabels["message.send"],
  "card.list": ["Cards listed", "Listing cards"],
  "card.answer": ["Card answered", "Answering card"],
  link: ["Link read", "Reading link"],
};
const VALUE_FLAGS = new Set([
  "as",
  "page",
  "agent",
  "model",
  "effort",
  "mode",
  "title",
  "repo",
  "base",
  "name",
  "status",
  "workspace",
  "message",
  "message-file",
  "request-id",
  "turn",
  "until",
  "timeout",
  "after",
  "limit",
  "events",
  "option",
  "answers",
  "text",
]);
const BOOL_FLAGS = new Set([
  "json",
  "help",
  "version",
  "fast",
  "no-fast",
  "notify",
  "tree",
  "any",
  "summary",
  "last",
  "include-tools",
  "steer",
  "new-turn",
  "deny",
]);
const MAX_PRESENTATION_INPUT = 64_000;

export interface LocalCliTarget {
  href: string;
  fallback?: Pick<LocalMessageChatRef, "title" | "agentId">;
}
export interface LocalCliPresentation {
  command: LocalCommand | "help";
  label: string;
  preview: string;
  targets: LocalCliTarget[];
  /** What was written to a chat, for the new agent chat. */
  message?: string;
}

function localMcp(tool: AgentToolMessage): boolean {
  if (tool.toolKind !== "mcp") return false;
  const input = toolRecord(tool.rawInput);
  if (typeof input.server === "string")
    return input.server === "zeros_local" && input.tool === "run";
  if (
    typeof input.providerIdentifier === "string" &&
    !input.providerIdentifier.startsWith("mcp__")
  )
    return (
      input.providerIdentifier === "zeros_local" && input.toolName === "run"
    );
  return [input.toolName, input.providerIdentifier, tool.title].some(
    (name) =>
      typeof name === "string" &&
      name.replace(/^MCP /, "") === "mcp__zeros_local__run",
  );
}

function recordInput(value: unknown): Record<string, unknown> {
  if (typeof value === "string" && value.length <= MAX_PRESENTATION_INPUT) {
    try {
      return toolRecord(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return toolRecord(value);
}

function invocation(
  tool: AgentToolMessage,
): { args: string[]; preview: string; stdin?: string } | null {
  if (localMcp(tool)) {
    const input = toolRecord(tool.rawInput);
    for (const value of [input, input.arguments, input.args, input.input]) {
      const args = recordInput(value).args;
      if (
        Array.isArray(args) &&
        args.length <= 512 &&
        args.every((arg) => typeof arg === "string") &&
        args.reduce((n, arg) => n + arg.length, 0) <= MAX_PRESENTATION_INPUT
      )
        return {
          args,
          preview: `zeros local ${args.map((arg) => (/^[\w./:%=-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(" ")}`,
        };
    }
    return null;
  }
  if (tool.toolKind !== "execute") return null;
  const preview = displayCommand(tool.rawInput, true);
  if (!preview || preview.length > MAX_PRESENTATION_INPUT) return null;
  // Only the quoted executable variable and a literal stdin heredoc are
  // special. Never evaluate expansions or unwrap a compound command.
  const literal = preview.replace(
    /^\s*"\$(?:ZEROS_LOCAL_CLI|\{ZEROS_LOCAL_CLI\})"(?=\s)/,
    "zeros",
  );
  const plain = literalCommandWords({ command: literal.trim() });
  const heredoc = plain ? null : literalStdinHeredoc(literal);
  const words = plain ?? heredoc?.words;
  return words &&
    /^(?:.*\/)?zeros$/.test(words[0] ?? "") &&
    words[1] === "local"
    ? { args: words.slice(2), preview, ...(heredoc && { stdin: heredoc.body }) }
    : null;
}

/** Presentation grammar only: skip flag values before reading operands so a
 * prompt containing command/link text cannot masquerade as a target. Engine
 * validation remains the only authority; no renderer imports its parser. */
function parseArgs(args: string[]) {
  const words: string[] = [];
  const flags = new Map<string, string>();
  let help = false;
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!positional && arg === "--") {
      positional = true;
      continue;
    }
    if (!positional && (arg.startsWith("--") || arg === "-h")) {
      const equal = arg.indexOf("=");
      const name =
        arg === "-h" ? "help" : arg.slice(2, equal < 0 ? undefined : equal);
      if (VALUE_FLAGS.has(name)) {
        const value = equal < 0 ? args[++i] : arg.slice(equal + 1);
        if (value === undefined) return null;
        flags.set(name, value);
      } else if (BOOL_FLAGS.has(name) && equal < 0) {
        help ||= name === "help" || name === "version";
      } else return null;
    } else words.push(arg);
  }
  if (help || words[0] === "guide")
    return { command: "help" as const, operands: [], flags };
  const single = ["whoami", "models", "link"].includes(words[0]);
  const command = single ? words[0] : `${words[0]}.${words[1]}`;
  if (!(LOCAL_COMMANDS as readonly string[]).includes(command)) return null;
  return {
    command: command as LocalCommand,
    operands: words.slice(single ? 1 : 2),
    flags,
  };
}

/** Only known provider wrappers and successful protocol envelopes are read.
 * Bound strings, traversal and depth before parsing untrusted tool output. */
function resultEnvelope(
  value: unknown,
  budget = { nodes: 64, chars: MAX_PRESENTATION_INPUT },
  depth = 0,
): Record<string, unknown> | null {
  if (depth > 6 || budget.nodes-- <= 0) return null;
  if (typeof value === "string") {
    if (value.length > budget.chars) return null;
    budget.chars -= value.length;
    try {
      return resultEnvelope(JSON.parse(value), budget, depth + 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const part of value.slice(0, 32)) {
      const result = resultEnvelope(part, budget, depth + 1);
      if (result) return result;
    }
    return null;
  }
  const record = toolRecord(value);
  if (record.ok === true && record.protocol === 1)
    return toolRecord(record.result);
  if (record.type === "image" || record.type === "audio") return null;
  for (const field of [
    "structuredContent",
    "content",
    "stdout",
    "output",
    "text",
    "value",
    "result",
    "success",
  ]) {
    if (!(field in record)) continue;
    const result = resultEnvelope(record[field], budget, depth + 1);
    if (result) return result;
  }
  return null;
}

export function localCliPresentation(
  tool: AgentToolMessage,
  scheme: LocalLinkScheme,
): LocalCliPresentation | null {
  const call = invocation(tool);
  if (!call) return null;
  const parsed = parseArgs(call.args);
  if (!parsed) return null;
  const { command, operands, flags } = parsed;
  if (call.stdin !== undefined && (flags.get("message-file") !== "-" || !["chat.create", "workspace.create", "message.send"].includes(command)))
    return null;
  const targets: LocalCliTarget[] = [];
  const add = (
    value: unknown,
    kind: "chat" | "workspace",
    fallback?: LocalCliTarget["fallback"],
  ) => {
    if (typeof value !== "string" || !value) return;
    let href: string;
    try {
      href = parseLocalLink(value)
        ? value
        : formatLocalLink(scheme, kind, value);
    } catch {
      return;
    }
    if (!targets.some((target) => target.href === href))
      targets.push({ href, ...(fallback ? { fallback } : {}) });
  };
  if (command === "chat.wait")
    for (const operand of operands) add(operand, "chat");
  else if (
    [
      "chat.status",
      "chat.messages",
      "chat.cancel",
      "chat.follow",
      "chat.unfollow",
      "message.send",
      "card.list",
    ].includes(command)
  )
    add(operands[0], "chat");
  else if (
    [
      "workspace.status",
      "workspace.rename",
      "workspace.set-status",
      "workspace.archive",
    ].includes(command)
  )
    add(operands[0], "workspace");
  else if (command === "link")
    add(
      operands[0],
      /^(?:ws_|folder:)/.test(operands[0] ?? "") ? "workspace" : "chat",
    );
  if (
    command === "chat.list" ||
    command === "chat.search" ||
    command === "chat.create"
  )
    add(flags.get("workspace"), "workspace");
  if (command === "chat.create" || command === "workspace.create") {
    const result =
      resultEnvelope(tool.rawOutput) ?? resultEnvelope(tool.content);
    if (result) {
      const chat = command === "chat.create" ? result : toolRecord(result.chat);
      const workspace = toolRecord(result.workspace);
      add(workspace.link ?? workspace.workspaceId, "workspace");
      add(
        chat.link ?? chat.chatId,
        "chat",
        typeof chat.title === "string"
          ? {
              title: chat.title.slice(0, 500),
              agentId: typeof chat.agent === "string" ? chat.agent : null,
            }
          : undefined,
      );
    }
  }
  const running = tool.status === "pending" || tool.status === "in_progress";
  const message = call.stdin ?? flags.get("message");
  return {
    command,
    ...(message?.trim() && { message }),
    label:
      command === "help" ? "Local CLI help" : LABELS[command][running ? 1 : 0],
    preview: call.preview.replace(/\s+/g, " ").trim().slice(0, 300),
    targets,
  };
}
