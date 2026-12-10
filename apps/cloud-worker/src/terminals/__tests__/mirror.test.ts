import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal, type ITerminalAddon } from "@xterm/headless";
import { expect, it } from "vitest";
import { TerminalMirror } from "../mirror";

it("serializes emoji at the renderer's Unicode 11 widths, so a reattach keeps later columns", async () => {
  const mirror = new TerminalMirror(40, 5);
  mirror.write("\u{1F680}ab\x1b[1;19Hrp");
  const snapshot = await mirror.snapshot();
  // The desktop renderer's xterm uses Unicode 11 widths.
  const view = new Terminal({ cols: 40, rows: 5, allowProposedApi: true });
  view.loadAddon(new Unicode11Addon() as unknown as ITerminalAddon);
  view.unicode.activeVersion = "11";
  await new Promise<void>((done) => view.write(snapshot.data, done));
  const line = view.buffer.active.getLine(0);
  expect(line?.getCell(2)?.getChars()).toBe("a");
  expect(line?.getCell(18)?.getChars()).toBe("r");
  view.dispose();
  mirror.dispose();
});
