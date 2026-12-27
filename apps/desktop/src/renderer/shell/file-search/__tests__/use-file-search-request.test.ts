// @vitest-environment jsdom
import { act, createElement, useCallback, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { requestTextSearch } from "../../palette-requests";
import { useFileSearchRequest, type FileSearchRequest } from "../use-file-search-request";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, request: FileSearchRequest, isOpen: boolean;
function Probe() {
  const [open, setOpen] = useState(false);
  isOpen = open;
  request = useFileSearchRequest(open, useCallback(() => setOpen(true), []));
  return null;
}
const press = (init: KeyboardEventInit = {}, target: Element = document.body) => {
  const event = new KeyboardEvent("keydown", { key: "F", code: "KeyF", metaKey: true, shiftKey: true, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe)));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

it("opens with the selected words before the focused editor sees the key", () => {
  document.body.innerHTML = '<input value="find cookie">';
  const field = document.querySelector("input")!, inner = vi.fn();
  field.addEventListener("keydown", inner);
  field.focus();
  field.setSelectionRange(5, 11);
  expect(press({}, field).defaultPrevented).toBe(true);
  expect([isOpen, request, inner.mock.calls.length]).toEqual([true, { nonce: 1, words: "cookie" }, 0]);
  // Pressed again in the popup: its words are selected once more, and stay.
  press({}, field);
  expect(request).toEqual({ nonce: 2, words: undefined });
});

it("leaves ⌘F, a held key and half-written words alone", () => {
  press({ shiftKey: false, key: "f" });
  expect(press({ isComposing: true }).defaultPrevented).toBe(false);
  press({ repeat: true });
  expect([isOpen, request.nonce]).toEqual([false, 0]);
});

it("opens where another part of the window asks for it", () => {
  act(() => requestTextSearch("thirty"));
  expect([isOpen, request]).toEqual([true, { nonce: 1, words: "thirty" }]);
  act(() => root.unmount());
  requestTextSearch("late");
  expect(request.words).toBe("thirty");
  root = createRoot(document.createElement("div"));
});
