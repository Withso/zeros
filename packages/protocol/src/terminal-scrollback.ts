/** Terminal scrollback is chosen as a memory size per terminal, shared by the
 * renderer's xterm and the engine and cloud-worker mirrors. Each side turns it
 * into a row count from its own terminal width. */

const MB = 1024 * 1024;

/** xterm keeps three 32-bit words per cell, whatever the cell holds. */
const TERMINAL_CELL_BYTES = 12;

export const TERMINAL_SCROLLBACK_SIZES = [1 * MB, 2 * MB, 5 * MB, 10 * MB] as const;
export type TerminalScrollbackBytes = (typeof TERMINAL_SCROLLBACK_SIZES)[number];

/** About the 2,000 rows terminals kept before the size was a setting. */
export const DEFAULT_TERMINAL_SCROLLBACK_BYTES: TerminalScrollbackBytes = 2 * MB;

/** A reattach replays at least the earlier fixed budget and stays well under
 * the cloud terminal socket's frame limit. */
const MIN_SNAPSHOT_BYTES = 256 * 1024;
const MAX_SNAPSHOT_BYTES = 1 * MB;

export function isTerminalScrollbackBytes(value: unknown): value is TerminalScrollbackBytes {
  return (TERMINAL_SCROLLBACK_SIZES as readonly unknown[]).includes(value);
}

/** Unknown values, including ones from a newer build, use the default. */
export function terminalScrollbackBytes(value: unknown): TerminalScrollbackBytes {
  return isTerminalScrollbackBytes(value) ? value : DEFAULT_TERMINAL_SCROLLBACK_BYTES;
}

export function terminalScrollbackLines(bytes: unknown, cols: number): number {
  const width = Number.isFinite(cols) && cols >= 1 ? Math.floor(cols) : 80;
  return Math.floor(terminalScrollbackBytes(bytes) / (width * TERMINAL_CELL_BYTES));
}

/** Serialized text is roughly a twelfth of the resident buffer; allow for styling. */
export function terminalSnapshotMaxBytes(bytes: unknown): number {
  return Math.min(MAX_SNAPSHOT_BYTES, Math.max(MIN_SNAPSHOT_BYTES, Math.floor(terminalScrollbackBytes(bytes) / 8)));
}

/** Scrollback rows to try, most first, until a reattach snapshot fits its
 * byte budget. The last rung is the visible screen alone. */
export function terminalSnapshotLadder(lines: number): number[] {
  return [lines, ...[4000, 2000, 1000, 500, 200, 50, 0].filter((rung) => rung < lines)];
}
