import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal, type ITerminalAddon } from "@xterm/headless";
import { describe, it, expect } from "vitest";
import { TerminalMirror } from "../mirror";

// Exercise the real xterm serialization path, which the PTY service tests replace with a fake.

describe("TerminalMirror", () => {
  it("drains late PTY bytes into bounded plain text without a renderer", async () => {
    const mirror = new TerminalMirror(80, 24);
    for (let index = 0; index < 240; index++) mirror.write(`row ${index}\r\n`);
    mirror.write("\x1b]2;unpersisted title\x07\x1b]52;c;ZmFrZQ==\x07");
    mirror.write("\x1b[c\x1b[6n\x9b6n\x9d2;unpersisted title\x07\x1b[31mlate output\x1b[0m");
    const history = await mirror.historyText();
    expect(history.split("\n")).toHaveLength(200);
    expect(history).toContain("late output");
    expect(history).not.toContain("row 0\n");
    expect(history).not.toContain("unpersisted title");
    expect(history).not.toMatch(/[^\S \n]/);
    mirror.dispose();
  });
  it("serializes the resolved screen so a reattach repaints prior output", async () => {
    const m = new TerminalMirror(80, 24);
    m.write("first line\r\n");
    m.write("second \x1b[31mred\x1b[0m line\r\n");
    const snap = await m.snapshot();
    expect(snap.bytes).toBeGreaterThan(0);
    expect(snap.truncated).toBe(false);
    expect(snap.data).toContain("first line");
    expect(snap.data).toContain("second");
    m.dispose();
  });

  it("serializes emoji at the renderer's Unicode 11 widths, so a reattach keeps later columns", async () => {
    const m = new TerminalMirror(40, 5);
    m.write("\u{1F680}ab\x1b[1;19Hrp");
    const snap = await m.snapshot();
    // The renderer's xterm: Unicode 11 widths (terminal-glyphs.ts).
    const view = new Terminal({ cols: 40, rows: 5, allowProposedApi: true });
    view.loadAddon(new Unicode11Addon() as unknown as ITerminalAddon);
    view.unicode.activeVersion = "11";
    await new Promise<void>((done) => view.write(snap.data, done));
    const line = view.buffer.active.getLine(0);
    expect(line?.getCell(2)?.getChars()).toBe("a");
    expect(line?.getCell(18)?.getChars()).toBe("r");
    view.dispose();
    m.dispose();
  });

  it("resize reflows the grid without throwing", async () => {
    const m = new TerminalMirror(80, 24);
    m.write("hello world\r\n");
    m.resize(120, 40);
    const snap = await m.snapshot();
    expect(snap.data).toContain("hello world");
    m.dispose();
  });

  it("snapshot stays within the byte budget (truncates scrollback if needed)", async () => {
    const m = new TerminalMirror(80, 24);
    for (let i = 0; i < 5000; i++) m.write(`line ${i} ${"x".repeat(60)}\r\n`);
    const snap = await m.snapshot();
    expect(snap.bytes).toBeLessThanOrEqual(256 * 1024);
    expect(snap.data).toContain("line 4999");
    m.dispose();
  });

  it("dispose is idempotent", () => {
    const m = new TerminalMirror(80, 24);
    m.dispose();
    expect(() => m.dispose()).not.toThrow();
  });
});
