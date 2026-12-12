// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

import { changesFileOnScreen, handleViewedShortcut } from "../use-viewed-hotkey";

function keydown(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent("keydown", { cancelable: true, code: "KeyV", key: "v", ...init });
}

describe("handleViewedShortcut", () => {
  it("runs on Option-Command-V only", () => {
    const toggle = vi.fn();
    const chord = keydown({ metaKey: true, altKey: true });
    handleViewedShortcut(chord, toggle);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(chord.defaultPrevented).toBe(true);

    for (const init of [
      { metaKey: true },
      { ctrlKey: true },
      { altKey: true, key: "√" },
      { metaKey: true, altKey: true, shiftKey: true },
      { metaKey: true, altKey: true, ctrlKey: true },
      { metaKey: true, altKey: true, repeat: true },
      { metaKey: true, altKey: true, key: "c", code: "KeyC" },
    ]) {
      const event = keydown(init);
      handleViewedShortcut(event, toggle);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(toggle).toHaveBeenCalledTimes(1);
  });
});

describe("changesFileOnScreen", () => {
  const order = ["a", "b", "c"];
  const viewport = { top: 100, bottom: 600 };

  it("picks the last file whose header reached the top", () => {
    expect(changesFileOnScreen(order, new Map([["a", -300], ["b", 100], ["c", 400]]), viewport)).toBe("b");
    expect(changesFileOnScreen(order, new Map([["c", 400], ["b", 100.5], ["a", 100]]), viewport)).toBe("b");
  });

  it("falls back to the first header drawn in the viewport", () => {
    expect(changesFileOnScreen(order, new Map([["b", 120], ["c", 400]]), viewport)).toBe("b");
    expect(changesFileOnScreen(order, new Map([["c", 700]]), viewport)).toBeNull();
    expect(changesFileOnScreen(order, new Map(), viewport)).toBeNull();
  });
});
