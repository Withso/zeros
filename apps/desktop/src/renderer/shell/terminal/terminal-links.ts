import type { ILink, Terminal } from "@xterm/xterm";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { handleWorkspaceLoopback } from "../../platform/workspace-links";
import { shellOpenUrl } from "../../platform/app";

const MAX_LINK_CELLS = 4096;

export function activateTerminalLink(cwd: string, event: MouseEvent, text: string): void {
  if ((!event.metaKey && event.button !== 1) || !normalizeExternalHttpUrl(text)) return;
  const handled = handleWorkspaceLoopback(cwd, text);
  if (handled || event.metaKey) event.preventDefault();
  if (!handled && event.metaKey) void shellOpenUrl(text).catch(() => {});
}

function trimLink(text: string): string {
  text = text.replace(/[.,;:!?]+$/, "");
  const openForClose = { ")": "(", "]": "[", "}": "{" } as const;
  const unmatched = { ")": 0, "]": 0, "}": 0 };
  for (const close of Object.keys(openForClose) as (keyof typeof openForClose)[]) {
    unmatched[close] = text.split(close).length - text.split(openForClose[close]).length;
  }
  while (text.length) {
    const end = text.at(-1) as keyof typeof openForClose;
    if (!(unmatched[end] > 0)) break;
    unmatched[end]--;
    text = text.slice(0, -1);
  }
  return text;
}

export function terminalLinksAt(terminal: Terminal, line: number, cwd: string): ILink[] {
  const buffer = terminal.buffer.active;
  const row = line - 1;
  let first = row;
  let last = row;
  const maxRows = Math.ceil(MAX_LINK_CELLS / terminal.cols);
  while (row - first < maxRows && buffer.getLine(first)?.isWrapped) first--;
  while (last - row < maxRows && buffer.getLine(last + 1)?.isWrapped) last++;

  // Map JS string offsets back to xterm cells. Graphemes may occupy multiple
  // code units, and a double-width character owns the following empty cell.
  const starts: { x: number; y: number }[] = [];
  const ends: { x: number; y: number }[] = [];
  const cell = buffer.getNullCell();
  let text = "";
  for (let y = first; y <= last; y++) {
    const bufferLine = buffer.getLine(y);
    if (!bufferLine) continue;
    for (let x = 0; x < terminal.cols; x++) {
      const value = bufferLine.getCell(x, cell);
      if (!value?.getWidth()) continue;
      const chars = value.getChars();
      if (!chars && x === terminal.cols - 1 && buffer.getLine(y + 1)?.isWrapped &&
          buffer.getLine(y + 1)?.getCell(0)?.getWidth() === 2) continue;
      const part = chars || " ";
      for (let i = 0; i < part.length; i++) {
        starts.push({ x: x + 1, y: y + 1 });
        ends.push({ x: x + value.getWidth(), y: y + 1 });
      }
      text += part;
    }
  }

  const links: ILink[] = [];
  for (const match of text.matchAll(/(?<![\w+./:-])https?:\/\/[^\s<>"'`]+/gi)) {
    if (match[0].length > MAX_LINK_CELLS) continue;
    const url = trimLink(match[0]);
    if (!normalizeExternalHttpUrl(url)) continue;
    if (match.index + match[0].length === text.length && buffer.getLine(last + 1)?.isWrapped)
      continue;
    const start = starts[match.index];
    const end = ends[match.index + url.length - 1];
    if (start.y <= line && end.y >= line)
      links.push({ text: url, range: { start, end }, activate: (event, text) => activateTerminalLink(cwd, event, text) });
  }
  return links;
}
