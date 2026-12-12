import { describe, expect, it } from "vitest";

import {
  matchesOpenBrowserHotkey,
  openBrowserHotkeyEnabled,
} from "../use-open-browser-hotkey";

function key(
  overrides: Partial<
    Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "code" | "key">
  > = {},
) {
  return {
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: true,
    code: "KeyB",
    key: "B",
    ...overrides,
  };
}

describe("matchesOpenBrowserHotkey", () => {
  it("accepts Command/Ctrl-Shift-B", () => {
    expect(matchesOpenBrowserHotkey(key())).toBe(true);
    expect(
      matchesOpenBrowserHotkey(key({ metaKey: false, ctrlKey: true })),
    ).toBe(true);
  });

  it.each([["Russian", "И"], ["Hebrew", "נ"]])(
    "accepts Shift+Command+B on %s by physical position",
    (_, letter) => expect(matchesOpenBrowserHotkey(key({ key: letter }))).toBe(true),
  );

  it("rejects missing Shift, Option, and unrelated keys", () => {
    expect(matchesOpenBrowserHotkey(key({ shiftKey: false }))).toBe(false);
    expect(matchesOpenBrowserHotkey(key({ altKey: true }))).toBe(false);
    expect(matchesOpenBrowserHotkey(key({ key: "D" }))).toBe(false);
    expect(matchesOpenBrowserHotkey(key({ code: "KeyN" }))).toBe(true);
  });
});

describe("openBrowserHotkeyEnabled", () => {
  it("stands down in a cloud workspace, which has no Browser", () => {
    expect(
      openBrowserHotkeyEnabled(
        true,
        "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
      ),
    ).toBe(false);
  });

  it("stays on for a Local workspace and off when the shell disables it", () => {
    expect(openBrowserHotkeyEnabled(true, "/Users/me/app")).toBe(true);
    expect(openBrowserHotkeyEnabled(false, "/Users/me/app")).toBe(false);
  });
});
