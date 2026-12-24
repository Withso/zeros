import { describe, expect, it } from "vitest";

import { designFocusedControlKeepsKey } from "../design-focused-control-keys";

const SELECT = '[role="combobox"]', TOKEN = "[data-design-style-token]", TOOL = '[data-design-canvas-viewport] [role="toolbar"] button:not([data-design-pointer-focus])';
const keeps = (key: string, inside: string | null, modifiers: object = {}) =>
  designFocusedControlKeepsKey({ key, metaKey: false, ctrlKey: false, altKey: false, ...modifiers, target: {
    closest: (selector: string) => selector === inside ? {} : null,
  } } as unknown as KeyboardEvent);

describe("designFocusedControlKeepsKey", () => {
  it("leaves the letters and digits of a closed select to it", () => {
    for (const key of ["r", "S", "7", "\u043a"]) expect(keeps(key, SELECT)).toBe(true);
    for (const key of ["!", "Escape", "ArrowDown", "Backspace"]) expect(keeps(key, SELECT)).toBe(false);
    expect(keeps("d", SELECT, { metaKey: true })).toBe(false);
  });

  it("never deletes the layer from a focused token", () => {
    expect(keeps("Backspace", TOKEN)).toBe(true);
    expect(keeps("Delete", TOKEN)).toBe(true);
    expect(keeps("t", TOKEN)).toBe(false);
  });

  it("lets a tool reached by keyboard answer its own keys", () => {
    for (const key of ["Enter", " ", "Tab", "ArrowUp", "Backspace"]) expect(keeps(key, TOOL)).toBe(true);
    expect(keeps("Escape", TOOL)).toBe(false);
    expect(keeps("t", TOOL)).toBe(false);
  });

  it("keeps nothing for the canvas itself", () => {
    for (const key of ["Enter", " ", "Tab", "Backspace", "r"]) expect(keeps(key, null)).toBe(false);
    expect(designFocusedControlKeepsKey({ key: "r", target: null } as unknown as KeyboardEvent)).toBe(false);
  });
});
