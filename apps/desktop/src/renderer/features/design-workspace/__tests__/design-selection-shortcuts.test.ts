import { describe, expect, it } from "vitest";

import {
  designLayersShortcut,
  resolveDesignSelectionShortcut,
  type DesignSelectionShortcutEvent,
} from "../design-selection-shortcuts";

function shortcutEvent(
  overrides: Partial<DesignSelectionShortcutEvent> = {},
): DesignSelectionShortcutEvent {
  return {
    key: "c",
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    ...overrides,
  };
}

describe("design selection shortcuts", () => {
  it("maps native copy and deletion keys for a focused selection", () => {
    expect(resolveDesignSelectionShortcut(shortcutEvent(), false, true)).toBe(
      "copy",
    );
    expect(
      resolveDesignSelectionShortcut(
        shortcutEvent({ metaKey: false, ctrlKey: true, key: "C" }),
        false,
        true,
      ),
    ).toBe("copy");
    expect(
      resolveDesignSelectionShortcut(shortcutEvent({ key: "x" }), false, true),
    ).toBe("cut");
    expect(
      resolveDesignSelectionShortcut(shortcutEvent({ key: "x" }), true, true),
    ).toBeNull();
    expect(
      resolveDesignSelectionShortcut(shortcutEvent({ key: "d" }), false, true),
    ).toBe("duplicate");
    expect(
      resolveDesignSelectionShortcut(
        shortcutEvent({ key: "Delete", metaKey: false }),
        false,
        true,
      ),
    ).toBe("delete");
    expect(
      resolveDesignSelectionShortcut(
        shortcutEvent({ key: "Backspace", metaKey: false }),
        false,
        true,
      ),
    ).toBe("delete");
  });

  it("leaves editable fields and unrelated or inactive selections alone", () => {
    expect(
      resolveDesignSelectionShortcut(shortcutEvent(), true, true),
    ).toBeNull();
    expect(
      resolveDesignSelectionShortcut(shortcutEvent(), false, false),
    ).toBeNull();
    expect(
      resolveDesignSelectionShortcut(
        shortcutEvent({ key: "c", metaKey: false }),
        false,
        true,
      ),
    ).toBeNull();
    expect(
      resolveDesignSelectionShortcut(
        shortcutEvent({ key: "Delete", metaKey: false, shiftKey: true }),
        false,
        true,
      ),
    ).toBeNull();
  });

  it("rejects repeated, composing, handled, and alternate chords", () => {
    for (const overrides of [
      { repeat: true },
      { isComposing: true },
      { defaultPrevented: true },
      { altKey: true },
      { shiftKey: true },
    ]) {
      expect(
        resolveDesignSelectionShortcut(shortcutEvent(overrides), false, true),
      ).toBeNull();
    }
  });

  it("leaves Control+Command+C to the workspace's Copy link", () => {
    expect(resolveDesignSelectionShortcut(shortcutEvent({ ctrlKey: true }), false, true)).toBeNull();
  });

  it("knows the keys that need a layer, so they can wait for one", () => {
    const key = (key: string, modifiers: Partial<KeyboardEvent> = {}, code = "") => designLayersShortcut({ ...shortcutEvent({ key, metaKey: false, ...modifiers }), code } as KeyboardEvent);
    expect([key("d", { metaKey: true }), key("Backspace"), key("g", { metaKey: true }), key("G", { metaKey: true, shiftKey: true }),
      key("©", { metaKey: true, altKey: true }, "KeyG"), key("A", { shiftKey: true }), key("]"), key("[")]).toEqual(Array(8).fill(true));
    expect([key("a"), key("z", { metaKey: true }), key("ArrowLeft"), key("c", { metaKey: true }), key("Escape"), key("Backspace", { repeat: true })]).toEqual(Array(6).fill(false));
  });
});
