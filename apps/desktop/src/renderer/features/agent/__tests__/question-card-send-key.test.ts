// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { QuestionRequest, QuestionResponse } from "../../../platform/bridge/agent-events";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { setSendKey } from "../../settings/send-key";
import { QuestionCard } from "../question-card";

let root: Root, host: HTMLDivElement, answers: QuestionResponse[];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollIntoView ??= () => {};
  answers = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  setSendKey("mod-enter");
});
afterEach(() => { act(() => root.unmount()); host.remove(); setSendKey("enter"); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function ask(more: { secret?: boolean } = {}) {
  const request = {
    sessionId: "s", questionId: "q", nativeRequestId: "n", source: "native_rpc", blocking: true, allowDecline: false,
    questions: [{ id: "which", prompt: "Which one?", options: [{ id: "a", label: "The first" }], allowOther: true, ...more }],
  } as unknown as QuestionRequest;
  act(() => root.render(createElement(TooltipProvider, null, createElement(QuestionCard, { request, onRespond: answer => { answers.push(answer); } }))));
  // The card is on screen long enough for a key to be an answer.
  vi.spyOn(performance, "now").mockReturnValue(Number.MAX_SAFE_INTEGER);
}
const press = (key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { (document.activeElement ?? window).dispatchEvent(event); });
  return event.defaultPrevented;
};
const write = (value: string) => {
  const field = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.focus();
  });
};

it("adds a line in a written answer with Enter and submits it with ⌘Enter", () => {
  ask();
  press("0");
  write("Both");
  expect([press("Enter"), answers]).toEqual([false, []]);
  expect([press("Enter", { metaKey: true }), answers.length]).toEqual([true, 1]);
});

it("submits a chosen option with Enter, which writes nothing", () => {
  ask();
  press("1");
  press("Enter");
  expect(answers).toHaveLength(1);
});

it("ends a secret with Enter: it is one value", () => {
  ask({ secret: true });
  press("0");
  write("hunter2");
  press("Enter");
  expect(answers).toHaveLength(1);
});
