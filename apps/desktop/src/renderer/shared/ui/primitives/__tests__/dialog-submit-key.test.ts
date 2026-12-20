import { describe, expect, it } from "vitest";
import { isDialogSubmitKey } from "../dialog-submit-key";

const key = (overrides: Partial<Parameters<typeof isDialogSubmitKey>[0]> = {}) => ({
  key: "Enter",
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  keyCode: 13,
  nativeEvent: { isComposing: false },
  ...overrides,
});

describe("dialog submit shortcut", () => {
  it("submits on Command-Enter or Control-Enter", () => {
    expect(isDialogSubmitKey(key())).toBe(true);
    expect(isDialogSubmitKey(key({ metaKey: false, ctrlKey: true }))).toBe(true);
  });

  it("leaves plain Enter and Shift-Enter to insert a line", () => {
    expect(isDialogSubmitKey(key({ metaKey: false }))).toBe(false);
    expect(isDialogSubmitKey(key({ metaKey: false, shiftKey: true }))).toBe(false);
  });

  it("ignores other modifier combinations and keys", () => {
    expect(isDialogSubmitKey(key({ altKey: true }))).toBe(false);
    expect(isDialogSubmitKey(key({ shiftKey: true }))).toBe(false);
    expect(isDialogSubmitKey(key({ key: "a" }))).toBe(false);
  });

  it("never submits while an input method is composing", () => {
    expect(isDialogSubmitKey(key({ nativeEvent: { isComposing: true } }))).toBe(false);
    expect(isDialogSubmitKey(key({ keyCode: 229 }))).toBe(false);
  });

  it("does not resubmit while the keys are held down", () => {
    expect(isDialogSubmitKey(key({ repeat: true }))).toBe(false);
  });
});
