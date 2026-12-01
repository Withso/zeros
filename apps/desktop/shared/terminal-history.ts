export const TERMINAL_HISTORY_ROWS = 200;
export const TERMINAL_HISTORY_CHARS = 24 * 1024;
export const TERMINAL_HISTORY_SNAPSHOT_PATH = "/terminal-history";

export interface TerminalHistoryKey {
  folder: string;
  id: string;
}

export interface TerminalHistoryOutput {
  text: string;
  /** Number of characters before the current PTY's output, without a second copy. */
  prefixLength: number;
  pid: number;
  hasInput: boolean;
}

export interface TerminalHistorySnapshot extends TerminalHistoryKey {
  pid: number;
  text: string;
  observedAt: number;
}

export interface TerminalHistoryEntry {
  key: TerminalHistoryKey;
  output: TerminalHistoryOutput;
  observedAt?: number;
  clearGeneration?: number;
}

export interface TerminalHistoryRead {
  output?: TerminalHistoryOutput;
  clearGeneration?: number;
}

export function terminalHistoryKey({ folder, id }: TerminalHistoryKey): string {
  return JSON.stringify([folder, id]);
}

export function isTerminalHistoryKey(value: unknown): value is TerminalHistoryKey {
  if (!value || typeof value !== "object") return false;
  const { folder, id } = value as Partial<TerminalHistoryKey>;
  return typeof folder === "string" && folder.startsWith("/") && folder.length <= 4096 &&
    typeof id === "string" && id.length > 0 && id.length <= 256;
}

export function isTerminalHistoryOutput(value: unknown): value is TerminalHistoryOutput {
  if (!value || typeof value !== "object") return false;
  const { text, prefixLength, pid, hasInput } = value as TerminalHistoryOutput;
  return typeof text === "string" && text.length <= TERMINAL_HISTORY_CHARS &&
    Number.isSafeInteger(prefixLength) && prefixLength >= 0 && prefixLength <= text.length &&
    Number.isSafeInteger(pid) && pid >= 0 && typeof hasInput === "boolean";
}

export function stripTerminalControls(text: string): string {
  // Keep the transcript's line separators. The only controls passed to the
  // terminal at restore are added by Zeros after this step.
  return text.split("\n").map((line) => line.replace(/\p{Cc}/gu, "")).join("\n");
}

interface HistoryBuffer {
  readonly length: number;
  getLine(index: number): { readonly isWrapped: boolean; translateToString(trimRight?: boolean): string } | undefined;
}

export function readTerminalHistoryCells(
  buffer: HistoryBuffer,
  classify: (row: number) => "prefix" | "current" | undefined = () => "current",
): { prefix: string; current: string } {
  let last = buffer.length - 1;
  while (last >= 0 && !buffer.getLine(last)?.translateToString(true)) last--;
  const rows = { prefix: [] as string[], current: [] as string[] };
  let logicalLine = "";
  for (let index = Math.max(0, last - TERMINAL_HISTORY_ROWS + 1); index <= last; index++) {
    const owner = classify(index);
    if (!owner) continue;
    const wrapped = index < last && buffer.getLine(index + 1)?.isWrapped;
    logicalLine += buffer.getLine(index)?.translateToString(!wrapped) ?? "";
    if (!wrapped) {
      rows[owner].push(logicalLine);
      logicalLine = "";
    }
  }
  return {
    prefix: stripTerminalControls(rows.prefix.join("\n")).replace(/\n+$/u, ""),
    current: stripTerminalControls(rows.current.join("\n")).replace(/\n+$/u, ""),
  };
}

export function joinTerminalHistory(prefix: string, current: string, hasInput: boolean, pid: number): TerminalHistoryOutput {
  const repeatedPrompt = !hasInput && (prefix === current || prefix.endsWith(`\n${current}`));
  const tail = repeatedPrompt ? "" : current;
  const joined = [prefix, tail].filter(Boolean).join("\n");
  const rows = joined.split("\n");
  const lastRows = rows.slice(-TERMINAL_HISTORY_ROWS).join("\n");
  const text = lastRows.slice(-TERMINAL_HISTORY_CHARS).replace(/^[\uDC00-\uDFFF]/u, "");
  return { text, prefixLength: Math.max(0, prefix.length - (joined.length - text.length)), pid, hasInput };
}
