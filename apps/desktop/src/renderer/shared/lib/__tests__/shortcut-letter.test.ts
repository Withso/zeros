import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

it("uses the active layout when macOS Option rewrites a letter", async () => {
  const keyboard = Object.assign(new EventTarget(), {
    getLayoutMap: vi.fn()
      .mockResolvedValueOnce(new Map([["KeyK", "t"], ["KeyT", "y"]]))
      .mockResolvedValueOnce(new Map([["KeyF", "t"], ["KeyK", "e"]])),
  });
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  vi.stubGlobal("navigator", { keyboard });
  const { matchesShortcutLetter } = await import("../shortcut-letter");

  expect(matchesShortcutLetter({ key: "†", code: "KeyK", altKey: true }, "t")).toBe(true);
  expect(matchesShortcutLetter({ key: "¥", code: "KeyT", altKey: true }, "t")).toBe(false);
  expect(matchesShortcutLetter({ key: "†", code: "KeyK", altKey: false }, "t")).toBe(false);
  expect(matchesShortcutLetter({ key: "T", code: "KeyF", altKey: true }, "t")).toBe(true);

  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => {
    expect(matchesShortcutLetter({ key: "Dead", code: "KeyF", altKey: true }, "t")).toBe(true);
    expect(matchesShortcutLetter({ key: "†", code: "KeyK", altKey: true }, "t")).toBe(false);
  });
});
