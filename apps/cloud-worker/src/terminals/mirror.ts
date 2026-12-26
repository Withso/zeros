// Ported from apps/desktop/src/engine/pty/mirror.ts at 89202f45.
// Local stays unchanged; golden fixtures compare the resolved screen exactly.
// Cursor-relative TUI redraws need their original grid; serialize resolved state
// so a fresh terminal does not replay those bytes against the wrong layout.

import { Terminal } from "@xterm/headless";
import type { ITerminalAddon } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { clearTerminal } from "@zeros/protocol/terminal-clear";
import { registerTerminalKeyboard } from "@zeros/protocol/terminal-keyboard";
import {
  terminalScrollbackBytes,
  terminalScrollbackLines,
  terminalSnapshotLadder,
  terminalSnapshotMaxBytes,
} from "@zeros/protocol/terminal-scrollback";

// History per PTY follows the client's scrollback size as rows from the width.
// Dense styling can exceed a line-based cap, so a reattach reduces scrollback to
// a UTF-8 byte budget; the visible screen alone is the floor even if over it.

export interface TerminalSnapshot {
  /** Serialized escape-sequence blob to write verbatim into a fresh, same-size
   *  xterm to reproduce the resolved screen + scrollback. */
  data: string;
  /** True when scrollback was reduced below the full cap to fit
   *  the byte budget. The visible screen is always intact. */
  truncated: boolean;
  /** UTF-8 byte length of `data` — what actually rides the wire. */
  bytes: number;
}

export class TerminalMirror {
  private readonly term: Terminal;
  private readonly serializer: SerializeAddon;
  private readonly keyboard: ReturnType<typeof registerTerminalKeyboard>;
  private scrollbackBytes: number;

  constructor(cols: number, rows: number, scrollbackBytes?: number) {
    this.scrollbackBytes = terminalScrollbackBytes(scrollbackBytes);
    this.term = new Terminal({
      cols,
      rows,
      scrollback: terminalScrollbackLines(this.scrollbackBytes, cols),
      // Match the renderer's xterm so any proposed-API-gated escape handling
      // resolves identically here.
      allowProposedApi: true,
    });
    // The renderer measures with Unicode 11 widths; a replayed snapshot's cursor
    // moves must count wide characters the same way.
    this.term.loadAddon(new Unicode11Addon() as unknown as ITerminalAddon);
    this.term.unicode.activeVersion = "11";
    this.keyboard = registerTerminalKeyboard(this.term);
    this.serializer = new SerializeAddon();
    // The addon supports headless buffer/cols/rows/options at runtime; this cast
    // bridges only the packages' nominal Terminal types.
    this.term.loadAddon(this.serializer as unknown as ITerminalAddon);
  }

  /** Keep live writes asynchronous; snapshot drains them before reading the grid. */
  write(data: string): void {
    this.term.write(data);
  }

  clear(): void {
    clearTerminal(this.term);
  }

  /** Resolve once every queued write has been parsed into the grid. */
  flush(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.term.write("", resolve);
    });
  }

  /** Reconcile live and reattach dimensions: serialization expects a same-size target. */
  resize(cols: number, rows: number): void {
    if (cols === this.term.cols && rows === this.term.rows) return;
    try {
      this.term.resize(cols, rows);
    } catch {
      /* invalid dims — leave the grid as-is */
    }
    this.applyScrollback();
  }

  /** The latest client's size; rows follow the width so memory stays bounded. */
  setScrollbackBytes(bytes: number | undefined): void {
    this.scrollbackBytes = terminalScrollbackBytes(bytes);
    this.applyScrollback();
  }

  private applyScrollback(): void {
    const lines = terminalScrollbackLines(this.scrollbackBytes, this.term.cols);
    if (this.term.options.scrollback !== lines) this.term.options.scrollback = lines;
  }

  /** Drain writes before restoring the screen, modes and cursor into a same-size
   * xterm. Reduce scrollback to fit the byte budget while retaining the visible
   * screen even if it exceeds that budget; serializer failure keeps the last blob. */
  async snapshot(
    maxBytes: number = terminalSnapshotMaxBytes(this.scrollbackBytes),
    /** For a shell that will be restored after its process is gone: only the
     * normal buffer, without a full-screen program's screen or modes. */
    options: { restore?: boolean } = {},
  ): Promise<TerminalSnapshot> {
    await this.flush();
    let data = "";
    let bytes = 0;
    const keyboard = options.restore ? "" : this.keyboard.serialize();
    const ladder = terminalSnapshotLadder(this.term.options.scrollback ?? 0);
    for (let rung = 0; rung < ladder.length; rung++) {
      let blob: string;
      try {
        blob = keyboard + this.serializer.serialize({
          scrollback: ladder[rung],
          ...(options.restore ? { excludeAltBuffer: true, excludeModes: true } : {}),
        });
      } catch {
        // Keep any smaller blob already produced; otherwise empty replay.
        break;
      }
      data = blob;
      bytes = Buffer.byteLength(blob, "utf8");
      if (bytes <= maxBytes) {
        // rung 0 is the full scrollback cap — anything past it dropped history.
        return { data, truncated: rung > 0, bytes };
      }
    }
    // Ladder exhausted (even the visible screen exceeded the budget) or a
    // serialize threw mid-walk. Ship what we have, flag the trim.
    return { data, truncated: data.length > 0, bytes };
  }

  /** Plain text for agent tools: the newest logical lines of the active
   * screen and its retained scrollback, joined across soft wraps. */
  async lines(maxLines: number, maxBytes: number): Promise<{ lines: string[]; truncated: boolean }> {
    await this.flush();
    const buffer = this.term.buffer.active, logical: string[] = [];
    for (let index = 0; index < buffer.length; index++) {
      const line = buffer.getLine(index);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && logical.length) logical[logical.length - 1] += text;
      else logical.push(text);
    }
    while (logical.length && !logical[logical.length - 1].trim()) logical.pop();
    let lines = logical.slice(-maxLines), bytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    let truncated = logical.length > lines.length;
    while (lines.length > 1 && bytes > maxBytes) { bytes -= Buffer.byteLength(lines[0]) + 1; lines = lines.slice(1); truncated = true; }
    return { lines, truncated };
  }

  dispose(): void {
    try {
      this.serializer.dispose();
    } catch {
      /* already gone */
    }
    try {
      this.term.dispose();
    } catch {
      /* already gone */
    }
  }
}
