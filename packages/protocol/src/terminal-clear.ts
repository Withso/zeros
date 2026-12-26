/** Clears an xterm of the renderer, the engine or the cloud worker the same way,
 * so every copy of one terminal still agrees afterwards. */

interface TerminalLine {
  isWrapped: boolean;
}
/** xterm's own buffer. The public API clears only the screen being shown. */
interface TerminalBuffer {
  lines: {
    length: number;
    get(row: number): TerminalLine | undefined;
    push(line: TerminalLine): void;
    splice(start: number, count: number): void;
    trimStart(count: number): void;
  };
  ybase: number;
  ydisp: number;
  y: number;
  savedY: number;
  getBlankLine(attributes?: undefined): TerminalLine;
}
interface ClearableTerminal {
  readonly rows: number;
  write(data: string, callback: () => void): void;
  clear(): void;
  scrollToBottom(): void;
  clearSelection?(): void;
  refresh?(start: number, end: number): void;
}

/** Drops the screen and its history but keeps the line the cursor is on, with
 * all rows it wraps over. A full-screen program keeps its picture: only what
 * is behind it goes. Runs in turn with the output already written, and leaves
 * a half-received escape sequence to continue. */
export function clearTerminal(terminal: ClearableTerminal, cleared?: () => void): void {
  terminal.write("", () => {
    terminal.scrollToBottom();
    terminal.clearSelection?.();
    const core = (terminal as { _core?: { buffers?: { normal?: TerminalBuffer }; _onScroll?: { fire(event: { position: number }): void } } })._core;
    const buffer = core?.buffers?.normal;
    if (buffer) keepCursorLine(buffer, terminal.rows);
    else terminal.clear();
    core?._onScroll?.fire({ position: 0 });
    terminal.refresh?.(0, terminal.rows - 1);
    cleared?.();
  });
}

function keepCursorLine(buffer: TerminalBuffer, rows: number): void {
  const { lines } = buffer, cursor = buffer.ybase + buffer.y;
  let first = cursor, end = cursor + 1;
  while (first > 0 && cursor - first < rows - 1 && lines.get(first)?.isWrapped) first--;
  while (end < lines.length && end - first < rows && lines.get(end)?.isWrapped) end++;
  lines.splice(end, lines.length - end);
  lines.trimStart(first);
  const top = lines.get(0);
  if (top) top.isWrapped = false;
  while (lines.length < rows) lines.push(buffer.getBlankLine());
  buffer.ybase = 0;
  buffer.ydisp = 0;
  buffer.y = cursor - first;
  buffer.savedY = Math.min(Math.max(buffer.savedY - first, 0), rows - 1);
}
