import { afterEach, describe, expect, it, vi } from "vitest";
import { matchesCommandPaletteHotkey } from "../use-command-palette-hotkey";

const key = {
  code: "KeyK",
  key: "k",
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  isComposing: false,
};

const onPlatform = (platform: string) => vi.stubGlobal("navigator", { platform });

describe("command palette shortcut", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the layout letter for Command+K, including from a non-QWERTY position", () => {
    expect(matchesCommandPaletteHotkey({ ...key, code: "KeyV" })).toBe(true);
    expect(matchesCommandPaletteHotkey({ ...key, key: "t" })).toBe(false);
  });

  it("opens with Command+K only on a Mac, where Control+K deletes to the end of the line", () => {
    onPlatform("MacIntel");
    expect(matchesCommandPaletteHotkey(key)).toBe(true);
    expect(matchesCommandPaletteHotkey({ ...key, metaKey: false, ctrlKey: true })).toBe(false);
    expect(matchesCommandPaletteHotkey({ ...key, key: "л", metaKey: false, ctrlKey: true })).toBe(false);
  });

  it.each(["Win32", "Linux x86_64"])("opens with Control+K on %s", (platform) => {
    onPlatform(platform);
    expect(matchesCommandPaletteHotkey({ ...key, metaKey: false, ctrlKey: true })).toBe(true);
    expect(matchesCommandPaletteHotkey(key)).toBe(true);
  });

  it.each([["Russian", "л"], ["Hebrew", "ל"]])(
    "accepts Command+K on %s by physical position",
    (_, letter) => expect(matchesCommandPaletteHotkey({ ...key, key: letter })).toBe(true),
  );

  it.each([
    { metaKey: false },
    { altKey: true },
    { shiftKey: true },
    { code: "KeyJ", key: "j" },
    { repeat: true },
    { isComposing: true },
  ])(
    "leaves typing, other chords, composition and held keys alone: %j",
    (change) => {
      expect(matchesCommandPaletteHotkey({ ...key, ...change })).toBe(false);
    },
  );
});
