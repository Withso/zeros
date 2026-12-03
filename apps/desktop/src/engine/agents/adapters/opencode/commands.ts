import type { ContentBlock } from "@zeros/protocol/agent-events";
import { openCodeCommandCompletedCode, quietProviderNotice } from "@zeros/protocol/provider-notice-policy";
import type { AcpProviderDescriptor } from "../acp/descriptor";

const builtinCommands = new Set(["automation", "build", "compact", "goal", "init", "plan", "review"]);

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
  // v2.4.4's ACP config-option.ts advertises native commands, its built-in
  // compact row, then skills. Later versions must opt into the observed layout.
  if (input.runtimeVersion !== "2.4.4") return;
  const name = promptCommandName(input.prompt);
  if (!name || builtinCommands.has(name)) return;

  const commands = input.availableCommands;
  const compactIndex = commands.findIndex(command => command.name === "compact");
  const commandIndex = commands.findIndex(command => command.name === name && command.kind !== "skill");
  if (compactIndex < 0 || commandIndex < 0 || commandIndex >= compactIndex ||
      commands[compactIndex].description !== "Compact the session" ||
      new Set(commands.map(command => command.name)).size !== commands.length) return;

  const commandLabel = /^[\p{L}\p{M}\p{N}_.:-]{1,128}$/u.test(name) ? `/${name}` : "the command";
  return {
    ...quietProviderNotice(
      `${openCodeCommandCompletedCode}-${input.turnId}`,
      `OpenCode ran ${commandLabel}. This version does not stream its output.`,
    ),
    code: openCodeCommandCompletedCode,
  };
};
