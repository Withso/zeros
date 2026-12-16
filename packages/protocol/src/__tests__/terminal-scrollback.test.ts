import { describe, expect, it } from "vitest";
import {
  DEFAULT_TERMINAL_SCROLLBACK_BYTES,
  terminalScrollbackBytes,
  terminalScrollbackLines,
  terminalSnapshotLadder,
  terminalSnapshotMaxBytes,
} from "../terminal-scrollback";

const MB = 1024 * 1024;

describe("terminal scrollback size", () => {
  it("keeps about the earlier 2,000 rows by default", () => {
    expect(DEFAULT_TERMINAL_SCROLLBACK_BYTES).toBe(2 * MB);
    expect(terminalScrollbackLines(undefined, 80)).toBe(2184);
  });

  it("turns the size into fewer rows for wider terminals, so memory per terminal stays bounded", () => {
    for (const bytes of [1 * MB, 2 * MB, 5 * MB, 10 * MB]) {
      for (const cols of [40, 80, 120, 200, 500]) {
        const lines = terminalScrollbackLines(bytes, cols);
        expect(lines * cols * 12).toBeLessThanOrEqual(bytes);
        expect((lines + 1) * cols * 12).toBeGreaterThan(bytes);
      }
    }
    expect(terminalScrollbackLines(10 * MB, 120)).toBe(7281);
  });

  it("reads unknown sizes and widths as the defaults", () => {
    expect(terminalScrollbackBytes(3 * MB)).toBe(DEFAULT_TERMINAL_SCROLLBACK_BYTES);
    expect(terminalScrollbackBytes("10")).toBe(DEFAULT_TERMINAL_SCROLLBACK_BYTES);
    expect(terminalScrollbackBytes(10 * MB)).toBe(10 * MB);
    expect(terminalScrollbackLines(1 * MB, 0)).toBe(terminalScrollbackLines(1 * MB, 80));
    expect(terminalScrollbackLines(1 * MB, Number.NaN)).toBe(terminalScrollbackLines(1 * MB, 80));
  });

  it("scales the reattach budget from the earlier 256 KB up to 1 MB", () => {
    expect(terminalSnapshotMaxBytes(1 * MB)).toBe(256 * 1024);
    expect(terminalSnapshotMaxBytes(2 * MB)).toBe(256 * 1024);
    expect(terminalSnapshotMaxBytes(5 * MB)).toBe(640 * 1024);
    expect(terminalSnapshotMaxBytes(10 * MB)).toBe(1 * MB);
  });

  it("tries the full scrollback first and ends with the visible screen", () => {
    expect(terminalSnapshotLadder(2184)).toEqual([2184, 2000, 1000, 500, 200, 50, 0]);
    expect(terminalSnapshotLadder(873)).toEqual([873, 500, 200, 50, 0]);
  });
});
