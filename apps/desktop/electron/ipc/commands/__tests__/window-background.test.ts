// window_set_background: the live window always takes the colour; only a
// shipped-palette report is saved for the next launch's first frame.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let userData = "";
const setBackgroundColor = vi.fn();

vi.mock("electron", () => ({
  app: { getPath: () => userData },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false, setBackgroundColor }) },
  screen: {},
  systemPreferences: {},
  nativeTheme: {},
}));

const event = { sender: {} } as never;
const saved = () => path.join(userData, "window-background.json");

beforeEach(() => {
  userData = mkdtempSync(path.join(tmpdir(), "zeros-window-bg-"));
  setBackgroundColor.mockClear();
});
afterEach(() => rmSync(userData, { recursive: true, force: true }));

describe("window_set_background", () => {
  it("applies and saves a shipped-palette colour", async () => {
    const { windowSetBackground } = await import("../window");
    await windowSetBackground({ color: "#141414" }, event);
    expect(setBackgroundColor).toHaveBeenCalledWith("#141414");
    expect(JSON.parse(readFileSync(saved(), "utf8"))).toEqual({ backgroundColor: "#141414" });
  });

  it("applies a session-only colour without saving it", async () => {
    const { windowSetBackground } = await import("../window");
    await windowSetBackground({ color: "#fbfcff", persist: false }, event);
    expect(setBackgroundColor).toHaveBeenCalledWith("#fbfcff");
    expect(existsSync(saved())).toBe(false);
  });
});
