import type { ContentBlock } from "@zeros/protocol/agent-events";
import { openCodeCommandCompletedCode, quietProviderNotice } from "@zeros/protocol/provider-notice-policy";
import type { AcpProviderDescriptor } from "../acp/descriptor";
import { record } from "../acp/translate";

const builtinCommands = new Set(["automation", "build", "compact", "goal", "init", "plan", "review"]);

function openCodeCommandBoundary(commands: readonly unknown[], runtimeVersion?: string): number | undefined {
  // v2.4.4's ACP config-option.ts advertises native commands, its built-in
  // compact row, then skills. Later versions must opt into the observed layout.
  if (runtimeVersion !== "2.4.4") return;
  let compactIndex: number | undefined;
  const names = new Set<string>();
  for (const [index, entry] of commands.entries()) {
    const { name, description } = record(entry);
    if (typeof name !== "string" || !name || typeof description !== "string" || names.has(name)) return;
    names.add(name);
    if (name === "compact") {
      if (description !== "Compact the session") return;
      compactIndex = index;
    }
  }
  return compactIndex;
}

export function projectOpenCodeCommands(update: Record<string, unknown>, runtimeVersion?: string): void {
  if (update.sessionUpdate !== "available_commands_update" || !Array.isArray(update.availableCommands)) return;
  const boundary = openCodeCommandBoundary(update.availableCommands, runtimeVersion);
  if (boundary === undefined && !update.availableCommands.some(entry => Object.hasOwn(record(entry), "kind"))) return;
  update.availableCommands = update.availableCommands.map((entry, index) => {
    const command = record(entry);
    if (boundary !== undefined) return { ...command, kind: index > boundary ? "skill" : "command" };
    if (!Object.hasOwn(command, "kind")) return entry;
    const { kind: _kind, ...unclassified } = command;
    return unclassified;
  });
}

function promptCommandName(prompt: readonly ContentBlock[]): string | undefined {
  for (const block of prompt) {
    // OpenCode ignores audio. A resource before the slash can turn into visible
    // text during native preparation, so its presence leaves the prefix unknown.
    if (block.type === "audio") continue;
    if (block.type !== "text") return;
    const audience = block.annotations?.audience;
    if (audience?.length === 1 && (audience[0] === "assistant" || audience[0] === "user")) continue;
    const text = block.text.trimStart();
    if (text) return /^\/(\S+)/.exec(text)?.[1];
  }
}

export const openCodeEmptyPromptNotice: NonNullable<AcpProviderDescriptor["emptyPromptNotice"]> = input => {
  const name = promptCommandName(input.prompt);
  if (!name || builtinCommands.has(name)) return;

  const commands = input.availableCommands;
  const compactIndex = openCodeCommandBoundary(commands, input.runtimeVersion);
  if (compactIndex === undefined) return;
  const commandIndex = commands.findIndex(command => command.name === name && command.kind !== "skill");
  if (commandIndex < 0 || commandIndex >= compactIndex) return;

  const commandLabel = /^[\p{L}\p{M}\p{N}_.:-]{1,128}$/u.test(name) ? `/${name}` : "the command";
  return {
    ...quietProviderNotice(
      `${openCodeCommandCompletedCode}-${input.turnId}`,
      `OpenCode ran ${commandLabel}. This version does not stream its output.`,
    ),
    code: openCodeCommandCompletedCode,
  };
};
