import { describe, expect, it } from "vitest";
import { isFeedbackSendKey } from "../feedback-send-key";

const key = (overrides: Partial<Parameters<typeof isFeedbackSendKey>[0]> = {}) => ({
  key: "Enter",
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  keyCode: 13,
  nativeEvent: { isComposing: false },
  ...overrides,
});

describe("feedback dialog send shortcut", () => {
  it("sends on Command-Enter or Control-Enter", () => {
    expect(isFeedbackSendKey(key())).toBe(true);
    expect(isFeedbackSendKey(key({ metaKey: false, ctrlKey: true }))).toBe(true);
  });

  it("leaves plain Enter and Shift-Enter to insert a line", () => {
    expect(isFeedbackSendKey(key({ metaKey: false }))).toBe(false);
    expect(isFeedbackSendKey(key({ metaKey: false, shiftKey: true }))).toBe(false);
  });

  it("ignores other modifier combinations and keys", () => {
    expect(isFeedbackSendKey(key({ altKey: true }))).toBe(false);
    expect(isFeedbackSendKey(key({ shiftKey: true }))).toBe(false);
    expect(isFeedbackSendKey(key({ key: "a" }))).toBe(false);
  });

  it("never sends while an input method is composing", () => {
    expect(isFeedbackSendKey(key({ nativeEvent: { isComposing: true } }))).toBe(false);
    expect(isFeedbackSendKey(key({ keyCode: 229 }))).toBe(false);
  });
});
