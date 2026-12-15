import { describe, expect, it, vi } from "vitest";

import { handlePreviewShortcut } from "../use-preview-hotkey";

const key = (init: Partial<KeyboardEvent>) => {
  const event = { key: "e", code: "KeyE", metaKey: true, altKey: false, ctrlKey: false, shiftKey: false, repeat: false, isComposing: false, defaultPrevented: false, preventDefault: vi.fn(), ...init };
  return event as unknown as KeyboardEvent;
};

describe("⌘E preview switch", () => {
  it("flips on ⌘E and claims the key", () => {
    const toggle = vi.fn();
    const event = key({});
    handlePreviewShortcut(event, toggle);
    expect(toggle).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it("leaves ⇧⌘E (Fast), ⌥⌘E, ⌃⌘E, plain E and repeats alone", () => {
    const toggle = vi.fn();
    for (const init of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: false }, { repeat: true }, { key: "r", code: "KeyR" }, { defaultPrevented: true }])
      handlePreviewShortcut(key(init), toggle);
    expect(toggle).not.toHaveBeenCalled();
  });
});
