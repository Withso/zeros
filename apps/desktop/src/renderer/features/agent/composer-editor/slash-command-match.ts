import type { AvailableCommand } from "../../../platform/bridge/agent-events";

// Editor-free so the sent bubble can share the composer's matching without
// loading TipTap.

/** The accent a known command takes, in the composer and in the sent bubble. */
export const SLASH_COMMAND_ACCENT = "text-yellow-text";

/** Each known `/name` in `text`: offsets of the slash through the name. */
export function slashCommandMatches(
  text: string,
  commands: readonly AvailableCommand[],
): Array<{ from: number; to: number; command: AvailableCommand }> {
  const byName = new Map(commands.map(command => [command.name, command]));
  const matches: Array<{ from: number; to: number; command: AvailableCommand }> = [];
  // Whitespace boundaries exclude URLs, repo paths and ordinary slash prose.
  // The terminator prevents coloring a command-shaped prefix of a path.
  for (const match of text.matchAll(/(^|\s)\/([a-zA-Z0-9][\w:-]*)(?=$|[\s.,!?;)\]}])/g)) {
    const command = byName.get(match[2]);
    if (!command) continue;
    const from = match.index! + match[1].length;
    matches.push({ from, to: from + match[2].length + 1, command });
  }
  return matches;
}

export type SentCommandRun =
  | { type: "text"; text: string }
  | { type: "command"; text: string }
  | { type: "skill"; name: string };

/** A sent prompt split the way the composer showed it: known commands keep
 *  their accent and skills their chip. Presentation only; the text is
 *  unchanged. */
export function sentCommandRuns(text: string, commands: readonly AvailableCommand[]): SentCommandRun[] {
  const runs: SentCommandRun[] = [];
  let at = 0;
  for (const { from, to, command } of slashCommandMatches(text, commands)) {
    if (from > at) runs.push({ type: "text", text: text.slice(at, from) });
    runs.push(command.kind === "skill" ? { type: "skill", name: command.name } : { type: "command", text: text.slice(from, to) });
    at = to;
  }
  if (at < text.length) runs.push({ type: "text", text: text.slice(at) });
  return runs;
}
