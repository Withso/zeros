// Reads what an agent sent with a step. The five agents spell the same field
// differently (`file_path`, `filePath`, `Path`, `target_file`), and a step from
// another computer comes without it, so its title is read instead.

import type { AgentToolMessage } from "../../../use-agent-session";
import { commandReadActions, displayCommand } from "../../../renderers/tool-command";
import { toolRecord } from "../../../renderers/native-tool-presentation";
import { placeholderTitle } from "../../../renderers/tool-readiness";

const plainKey = (key: string) => key.replace(/[_-]/g, "").toLowerCase();

/** The first of these fields that holds words, whichever way the agent spells it. */
export function field(value: unknown, ...names: string[]): string | undefined {
  const entries = Object.entries(toolRecord(value));
  for (const name of names) {
    const wanted = plainKey(name);
    for (const [key, held] of entries) {
      if (plainKey(key) === wanted && typeof held === "string" && held.trim()) return held;
    }
  }
  return undefined;
}

/** One line, bounded: a line of the chat never holds more. */
export function oneLine(value: string | undefined, max = 300): string | undefined {
  const line = value?.slice(0, max * 4).replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A website without what nobody reads: `https://` and the last slash. */
export const address = (url: string): string => url.replace(/^https?:\/\//i, "").replace(/\/$/, "");

const PATHS = ["file_path", "path", "filePath", "target_file", "AbsolutePath", "notebook_path"];

/** The title without the verb an agent put before it ("Reading src/a.ts"). */
function titled(tool: AgentToolMessage, verbs: RegExp): string | undefined {
  const title = tool.title?.trim() ?? "";
  if (placeholderTitle(title)) return undefined;
  const rest = title.replace(verbs, "").trim();
  return rest && rest !== title ? rest : undefined;
}

/** The files a reading step read. One command of Codex can read several. */
export function readFiles(tool: AgentToolMessage): string[] {
  const several = commandReadActions(tool);
  if (several.length > 1) return several.map(({ path }) => path);
  const path = field(tool.rawInput, ...PATHS) ?? tool.locations?.[0]?.path ?? titled(tool, /^(?:reading|read|view(?:ing)?)\s+/i);
  return path ? [path] : [];
}

export function editedPath(tool: AgentToolMessage): string | undefined {
  return field(tool.rawInput, ...PATHS) ?? tool.locations?.[0]?.path
    ?? titled(tool, /^(?:editing|edit|writing|write|creating|create|deleting|delete)\s+/i);
}

export function folderOf(tool: AgentToolMessage): string | undefined {
  return field(tool.rawInput, "path", "dir", "directory", "DirectoryPath", "targetDirectory", "file_path")
    ?? titled(tool, /^(?:list(?:ing)?)\s+/i);
}

/** The command as somebody typed it. Antigravity and another computer only say "Run pnpm test", so it's taken out of that. */
export function commandOf(tool: AgentToolMessage): string | undefined {
  return displayCommand(tool.rawInput) ?? field(tool.rawInput, "CommandLine")
    ?? titled(tool, /^(?:running|run|executing|execute)\s+/i)
    ?? (placeholderTitle(tool.title) ? undefined : tool.title);
}

/** What the agent says a command is for. Claude and OpenCode say it. */
export const purposeOf = (tool: AgentToolMessage): string | undefined => oneLine(field(tool.rawInput, "description"), 160);

export function searchOf(tool: AgentToolMessage): { files: boolean; words: string | undefined } {
  const glob = field(tool.rawInput, "globPattern");
  const files = !!glob || /^(Glob|find_by_name)$/i.test(tool.title) || /^(Glob|find_by_name)\s+\S/i.test(tool.title) || /^Searching for\s+\S/.test(tool.title);
  const words = glob ?? field(tool.rawInput, "pattern", "query", "regex", "searchTerm")
    ?? titled(tool, /^(?:grep|glob|searching for|search)\s+/i);
  return { files, words: oneLine(words) };
}
