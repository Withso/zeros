import { describe, expect, it } from "vitest";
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

describe("command palette shortcut", () => {
  it("uses the layout letter for Command+K, including from a non-QWERTY position", () => {
    expect(matchesCommandPaletteHotkey({ ...key, code: "KeyV" })).toBe(true);
    expect(matchesCommandPaletteHotkey({ ...key, key: "t" })).toBe(false);
  });

  it("accepts Command+K and Control+K", () => {
    expect(matchesCommandPaletteHotkey(key)).toBe(true);
    expect(
      matchesCommandPaletteHotkey({ ...key, metaKey: false, ctrlKey: true }),
    ).toBe(true);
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
