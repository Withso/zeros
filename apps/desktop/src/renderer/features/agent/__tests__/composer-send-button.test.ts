import { describe, expect, it } from "vitest";
import { composerSendButton, composerSubmitState } from "../composer-submit-action";

const submit = (now: { running?: boolean; editing?: boolean; policy?: "queue" | "steer" } = {}) =>
  composerSubmitState({ streaming: !!now.running, hasDraft: true, editingQueuedMessage: !!now.editing, followUpPolicy: now.policy });
const button = (state: ReturnType<typeof submit>, now: Partial<Parameters<typeof composerSendButton>[1]> = {}) =>
  composerSendButton(state, { preparing: false, failed: false, held: false, empty: false, canSend: true, canSave: true, ...now });

describe("the Send button", () => {
  it.each([
    ["a message that can go", submit(), {}, "Send message", "Enter", false],
    ["an empty box", submit(), { empty: true, canSend: false }, "Send message", "Enter", true],
    ["a running turn", submit({ running: true }), {}, "Queue message", undefined, false],
    ["a running turn and an empty box", submit({ running: true }), { empty: true }, "Queue message", undefined, true],
    ["a running turn in a chat that can't be read yet", submit({ running: true }), { canSend: false }, "Queue message", undefined, false],
    ["an agent that is steered", submit({ running: true, policy: "steer" }), {}, "Steer agent", "Enter", false],
    ["a waiting message being changed", submit({ editing: true }), { canSend: false }, "Save message", "Enter", false],
    ["a waiting message emptied", submit({ editing: true, running: true }), { canSave: false }, "Save message", "Enter", true],
    ["a choice that isn't settled", submit(), { held: true }, "Send message", "Enter", true],
    ["a choice that isn't settled, while changing a waiting message", submit({ editing: true }), { held: true }, "Save message", "Enter", false],
    ["files still being read", submit(), { preparing: true }, "Submitting", undefined, true],
    ["files still being read for a change", submit({ editing: true }), { preparing: true }, "Save message", undefined, true],
  ] as const)("for %s", (_name, state, now, label, shortcut, disabled) => {
    expect(button(state, now)).toMatchObject({ label, shortcut, disabled });
  });

  it("shows a spinner while the message is on its way, and a failed chat first", () => {
    expect(button(submit()).status).toBe("ready");
    expect(button(submit(), { preparing: true }).status).toBe("submitted");
    expect(button(submit(), { preparing: true, failed: true }).status).toBe("error");
    // Sending again is the retry.
    expect(button(submit(), { failed: true }).disabled).toBe(false);
  });
});
