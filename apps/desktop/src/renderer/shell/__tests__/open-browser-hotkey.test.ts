import { describe, expect, it } from "vitest";

import { openBrowserHotkeyEnabled } from "../use-open-browser-hotkey";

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
