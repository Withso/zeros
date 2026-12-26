// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useToggleWorkbenchHotkey } from "../use-toggle-workbench-hotkey";

const toggle = vi.fn();
let root: Root;
function Probe() {
  useToggleWorkbenchHotkey(toggle);
  return createElement("div", null, createElement("textarea"), createElement("button"));
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  toggle.mockClear();
  const map = Promise.resolve(new Map([["KeyB", "b"]]));
  vi.stubGlobal("navigator", { keyboard: { getLayoutMap: () => map } });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(createElement(Probe)));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function press(from: "textarea" | "button", init: KeyboardEventInit) {
  const target = document.querySelector(from)!;
  target.focus();
  const event = new KeyboardEvent("keydown", { code: "KeyB", altKey: true, bubbles: true, cancelable: true, ...init });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}

it.each(["textarea", "button"] as const)("toggles the right panel with ⌥⌘B from a %s and types nothing", async (from) => {
  // Option turns the letter into "∫" on a Mac.
  const event = await press(from, { key: "∫", metaKey: true });
  expect(toggle).toHaveBeenCalledTimes(1);
  expect(event.defaultPrevented).toBe(true);
});

it("leaves AltGr+B to a text field, where it types a brace on some layouts", async () => {
  const typed = await press("textarea", { key: "{", ctrlKey: true });
  expect(toggle).not.toHaveBeenCalled();
  expect(typed.defaultPrevented).toBe(false);
  await press("button", { key: "{", ctrlKey: true });
  expect(toggle).toHaveBeenCalledTimes(1);
});

it.each([{ shiftKey: true }, { altKey: false }, { metaKey: false }])("leaves other chords alone: %j", async (change) => {
  await press("button", { key: "b", metaKey: true, ...change });
  expect(toggle).not.toHaveBeenCalled();
});
