// Terminal output for a chat: @terminal in the composer, and ⌘L or Add to
// chat on a terminal selection. Reads the mounted xterm's own buffer, which
// mirrors the Local engine's PTY or the cloud worker's, so both placements
// share one path. Prompt marks (OSC 133) split it into commands: A starts a
// prompt in Local and cloud shells; C, printed by cloud shells, starts a
// command's output.

import type { IBuffer, IMarker, Terminal } from "@xterm/xterm";

export const TERMINAL_OUTPUT_SOURCE = "terminal:";
/** Bounds for one attachment; the agent hears when earlier output was cut. */
export const TERMINAL_ATTACH_MAX_LINES = 400;
export const TERMINAL_ATTACH_MAX_CHARS = 40_000;
const MAX_MARKS = 64;

export type OutputTerminal = Pick<Terminal, "buffer" | "parser" | "registerMarker">;

interface Tracked {
  term: OutputTerminal;
  prompts: IMarker[];
  outputs: IMarker[];
}

const tracked = new Map<string, Set<Tracked>>();
/** `command`: empty where another computer runs it, which doesn't say. */
export interface TerminalRun { name: string; command: string }
/** A Run tab's PTY runs its action directly, without a prompt to read. */
const runs = new Map<string, TerminalRun>();

export function trackTerminalOutput(sessionId: string, term: OutputTerminal): () => void {
  const entry: Tracked = { term, prompts: [], outputs: [] };
  const mark = (list: IMarker[]) => {
    const marker = term.registerMarker(0);
    if (!marker) return;
    list.push(marker);
    while (list.length > MAX_MARKS) list.shift()!.dispose();
  };
  const handle = term.parser.registerOscHandler(133, (data) => {
    if (term.buffer.active.type === "normal") {
      if (data.startsWith("A")) mark(entry.prompts);
      else if (data.startsWith("C")) mark(entry.outputs);
    }
    return false;
  });
  let views = tracked.get(sessionId);
  if (!views) tracked.set(sessionId, views = new Set());
  views.add(entry);
  return () => {
    handle.dispose();
    for (const marker of [...entry.prompts, ...entry.outputs]) marker.dispose();
    views.delete(entry);
    if (views.size === 0 && tracked.get(sessionId) === views) tracked.delete(sessionId);
  };
}

export function setTerminalRuns(actions: Iterable<readonly [string, TerminalRun]>): void {
  for (const [sessionId, { name, command }] of actions) runs.set(sessionId, { name, command });
}

export function terminalRunName(sessionId: string): string | undefined {
  return runs.get(sessionId)?.name;
}

export function hasTerminalOutput(sessionId: string): boolean {
  return tracked.has(sessionId);
}

/** The view with the most history: several views can mirror one PTY. */
function viewOf(sessionId: string): Tracked | undefined {
  let best: Tracked | undefined;
  for (const view of tracked.get(sessionId) ?? [])
    if (!best || view.term.buffer.normal.length > best.term.buffer.normal.length) best = view;
  return best;
}

function rows(buffer: IBuffer, from: number, to: number): string[] {
  const lines: string[] = [];
  for (let row = Math.max(0, from); row < Math.min(to, buffer.length); row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

/** The last lines that fit the bounds, saying so when earlier ones were cut. */
export function boundTerminalText(lines: readonly string[]): string {
  const kept = lines.slice(-TERMINAL_ATTACH_MAX_LINES);
  let size = kept.reduce((total, line) => total + line.length + 1, 0);
  while (kept.length > 1 && size > TERMINAL_ATTACH_MAX_CHARS) size -= kept.shift()!.length + 1;
  let text = kept.join("\n");
  if (text.length > TERMINAL_ATTACH_MAX_CHARS) text = text.slice(-TERMINAL_ATTACH_MAX_CHARS);
  return kept.length < lines.length || text.length < size - 1
    ? `[Earlier output cut; this is the last part]\n${text}` : text;
}

/** A prompt line without the prompt: shells mark where it starts, not where
 *  it ends, so drop through the first prompt sign. */
export function commandFromPromptLine(line: string): string {
  const match = /^.*?[$%#❯➜>»]\s+/u.exec(line);
  return (match ? line.slice(match[0].length) : line).trim();
}

interface Block { start: number; output: number; end: number }

function blocks(view: Tracked): Block[] {
  const live = (list: IMarker[]) => list.filter((marker) => !marker.isDisposed && marker.line >= 0).map((marker) => marker.line);
  const prompts = [...new Set(live(view.prompts))].sort((a, b) => a - b);
  const outputs = live(view.outputs);
  const buffer = view.term.buffer.normal;
  return prompts.map((start, index) => {
    const end = prompts[index + 1] ?? buffer.length;
    let output = outputs.find((line) => line > start && line <= end);
    if (output === undefined) {
      output = start + 1;
      while (output < end && buffer.getLine(output)?.isWrapped) output++;
    }
    return { start, output, end };
  });
}

export interface TerminalCommand { command: string; text: string }

/** The terminal's finished commands, newest first, each with its output. */
export function recentTerminalCommands(sessionId: string, limit = 3): TerminalCommand[] {
  const view = viewOf(sessionId);
  if (!view) return [];
  const buffer = view.term.buffer.normal;
  const found: TerminalCommand[] = [];
  // The last block is the prompt waiting for input, or a command still running.
  for (const block of blocks(view).slice(0, -1).reverse()) {
    const command = commandFromPromptLine(rows(buffer, block.start, block.output).join(" "));
    if (!command) continue;
    found.push({ command, text: `$ ${command}\n${boundTerminalText(rows(buffer, block.output, block.end))}`.trimEnd() });
    if (found.length === limit) break;
  }
  return found;
}

/** Everything the terminal shows, bounded to its latest output. */
export function terminalOutputText(sessionId: string): string | null {
  const view = viewOf(sessionId);
  if (!view) return null;
  const lines = rows(view.term.buffer.normal, 0, view.term.buffer.normal.length);
  if (!lines.length) return null;
  const run = runs.get(sessionId)?.command;
  return run ? `$ ${run}\n${boundTerminalText(lines)}` : boundTerminalText(lines);
}

/** Selected text, after the command that produced it when the selection
 *  starts below that command's own line. */
export function terminalSelectionText(
  sessionId: string,
  term: OutputTerminal,
  selected: string,
  startRow: number,
): { text: string; command: string | null } {
  const body = boundTerminalText(selected.replace(/\s+$/, "").split("\n"));
  const view = [...(tracked.get(sessionId) ?? [])].find((candidate) => candidate.term === term);
  const block = view ? blocks(view).filter((candidate) => candidate.start <= startRow).at(-1) : undefined;
  const command = runs.get(sessionId)?.command || (block && startRow >= block.output
    ? commandFromPromptLine(rows(term.buffer.normal, block.start, block.output).join(" ")) || null : null);
  return { text: command ? `$ ${command}\n${body}` : body, command };
}

export function clearTerminalOutputForTesting(): void {
  tracked.clear();
  runs.clear();
}
