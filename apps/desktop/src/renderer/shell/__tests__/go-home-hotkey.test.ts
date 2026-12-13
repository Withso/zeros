import { describe, expect, it, vi } from "vitest";

import { handleGoHomeShortcut } from "../use-go-home-hotkey";

function press(overrides: Partial<KeyboardEvent> = {}) {
  const event = {
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: true,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    code: "KeyH",
    key: "H",
    preventDefault: vi.fn(),
    ...overrides,
  } as unknown as KeyboardEvent;
  const goHome = vi.fn();
  handleGoHomeShortcut(event, goHome);
  return { goHome, event };
}

describe("handleGoHomeShortcut", () => {
  it("goes Home on Shift+Command+H and claims the chord", () => {
    const { goHome, event } = press();
    expect(goHome).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it("accepts Ctrl+Shift+H and a non-Latin layout by physical key", () => {
    expect(press({ metaKey: false, ctrlKey: true }).goHome).toHaveBeenCalledOnce();
    expect(press({ key: "Р" }).goHome).toHaveBeenCalledOnce();
  });

  it("leaves ⌘H (Hide), ⌥⇧⌘H, other letters and key repeat alone", () => {
    for (const overrides of [
      { shiftKey: false, key: "h" },
      { altKey: true },
      { key: "J", code: "KeyJ" },
      { metaKey: false },
      { repeat: true },
    ]) {
      const { goHome, event } = press(overrides);
      expect(goHome).not.toHaveBeenCalled();
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
  });
});
