// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { PermissionCard } from "../permission-card";
import { QuestionCard } from "../question-card";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import type { QuestionRequest, RequestPermissionRequest } from "../../../platform/bridge/agent-events";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  host = root = null;
  vi.restoreAllMocks();
});

const request = {
  sessionId: "s",
  toolCall: { toolCallId: "t", title: "Run tests", kind: "execute", status: "pending", rawInput: {} },
  options: [
    { optionId: "yes", name: "Allow once", kind: "allow_once" },
    { optionId: "no", name: "Deny", kind: "reject_once" },
  ],
} as unknown as RequestPermissionRequest;

it("takes no key of somebody who was writing when it came for an answer, until they look up", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0), onRespond = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(TooltipProvider, null,
    createElement(PermissionCard, { request: { ...request, requiresExplicitApproval: true }, onRespond, chatId: "c", cwd: null }))));
  const press = (at: number, key: string) => {
    now.mockReturnValue(at);
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(document.activeElement?.textContent).toContain("No");
  expect(document.activeElement?.classList).toContain("focus-visible:outline-accent");
  // A focused button takes Enter and Space by itself, so these have to be stopped.
  expect([press(200, "o"), press(900, " "), press(1_800, "n"), press(2_700, "Enter")]).toEqual([false, true, false, true]);
  // Enter itself puts nothing off, so pressing it once more answers.
  expect(press(2_900, "Enter")).toBe(false);
  expect(onRespond).not.toHaveBeenCalled();
});

it("sends no answer to a question for somebody who was writing when it came, until they look up", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0), onRespond = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const question = {
    sessionId: "s", questionId: "q", nativeRequestId: "n", source: "native_rpc", blocking: true,
    questions: [{ id: "a", prompt: "Which one?", options: [{ id: "one", label: "One" }, { id: "two", label: "Two" }] }],
  } as unknown as QuestionRequest;
  await act(async () => root!.render(createElement(TooltipProvider, null, createElement(QuestionCard, { request: question, onRespond }))));
  // jsdom has no scrolling.
  Element.prototype.scrollIntoView = () => {};
  const press = (at: number, key: string) => act(async () => {
    now.mockReturnValue(at);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await press(200, "v");
  await press(900, "2");
  await press(1_800, "Enter");
  await press(1_850, "Escape");
  expect(onRespond).not.toHaveBeenCalled();
  await press(2_000, "2");
  await press(2_050, "Enter");
  expect(onRespond).toHaveBeenCalledExactlyOnceWith({ outcome: { outcome: "answered", answers: [expect.objectContaining({ selectedOptionIds: ["two"] })] } });
});

it("leaves Shift+Command+Backspace to Stop instead of answering No", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const onRespond = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(TooltipProvider, null,
    createElement(PermissionCard, { request, onRespond, chatId: "c", cwd: null }))));
  now.mockReturnValue(10_000);
  const press = (init: KeyboardEventInit) =>
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true, ...init }));

  press({ shiftKey: true, metaKey: true });
  press({ shiftKey: true, ctrlKey: true });
  expect(onRespond).not.toHaveBeenCalled();

  press({});
  expect(onRespond).toHaveBeenCalledWith({ outcome: { outcome: "selected", optionId: "no" } });
});

it("approves nothing with the Enter of a message that goes on after a pause, and answers at once for somebody who only answers", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0), onRespond = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(TooltipProvider, null, createElement(PermissionCard, { request, onRespond, chatId: "c", cwd: null }))));
  const press = (at: number, key: string, more: object = {}) => {
    now.mockReturnValue(at);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more }));
  };
  // The next word begins only after the card's first moment.
  press(600, "o"); press(700, "k"); press(850, "Enter"); press(900, "Backspace");
  expect(onRespond).not.toHaveBeenCalled();
  press(2_000, "c", { metaKey: true });
  press(2_050, "Enter");
  expect(onRespond).toHaveBeenCalledOnce();
});

it("sends a question's own answer with the Enter right after its last letter", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0), onRespond = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  Element.prototype.scrollIntoView = () => {};
  const question = {
    sessionId: "s", questionId: "q", nativeRequestId: "n", source: "native_rpc", blocking: true,
    questions: [{ id: "a", prompt: "Which one?", allowOther: true, options: [{ id: "one", label: "One" }] }],
  } as unknown as QuestionRequest;
  await act(async () => root!.render(createElement(TooltipProvider, null, createElement(QuestionCard, { request: question, onRespond }))));
  const press = (at: number, key: string) => act(async () => {
    now.mockReturnValue(at);
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await press(1_000, "0");
  const field = host.querySelector<HTMLInputElement>("input, textarea")!;
  await act(async () => { field.focus(); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, "Both"); field.dispatchEvent(new Event("input", { bubbles: true })); });
  await press(1_500, "h");
  await press(1_550, "Enter");
  expect(onRespond).toHaveBeenCalledOnce();
});
