// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ShortcutPatch } from "../../../../../shared/shortcut-changes";
import { loadShortcuts, saveShortcuts } from "../../../state/shortcuts";
import { useWorkspaceStore } from "../../../state/store";
import { usePaneNavigationHotkeys } from "../use-pane-navigation-hotkeys";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const tab = vi.fn(() => true), parent = vi.fn(() => true);
let root: Root;
function Pane() {
  const pane = useRef<HTMLDivElement | null>(null);
  usePaneNavigationHotkeys(pane, tab, parent);
  return createElement("div", { ref: pane },
    createElement("textarea", { id: "composer" }),
    createElement("div", { className: "xterm" }, createElement("textarea", { id: "terminal" })));
}
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(window, { __ZEROS_NATIVE__: { isElectron: true, on: () => () => {},
    invoke: async (command: string, args?: { patch: ShortcutPatch }) => ({ changes: command === "shortcuts_save" ? { ...args!.patch } : {}, damaged: false }) } });
  useWorkspaceStore.setState({ activePage: "workspace" });
  document.body.innerHTML = '<div></div><textarea id="elsewhere"></textarea>';
  root = createRoot(document.querySelector("div")!);
  act(() => root.render(createElement(Pane)));
});
afterEach(async () => {
  act(() => root.unmount());
  Object.assign(window, { __ZEROS_NATIVE__: { isElectron: true, on: () => () => {}, invoke: async () => ({ changes: {}, damaged: false }) } });
  await loadShortcuts();
});

function press(id: string, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { metaKey: true, bubbles: true, cancelable: true, ...init });
  document.getElementById(id)!.dispatchEvent(event);
  return event.defaultPrevented;
}
const NEXT_TAB = { key: "}", code: "BracketRight", shiftKey: true };
const NEXT_PARENT = { key: "]", code: "BracketRight" };

it("steps from the pane with the keyboard, and a focused terminal keeps ⇧⌘] but not ⌘]", () => {
  expect(press("composer", NEXT_TAB)).toBe(true);
  expect(press("composer", { key: "{", code: "BracketLeft", shiftKey: true })).toBe(true);
  expect(tab.mock.calls).toEqual([[1], [-1]]);
  expect(press("terminal", NEXT_TAB)).toBe(false);
  expect(press("elsewhere", NEXT_TAB)).toBe(false);
  expect(tab).toHaveBeenCalledTimes(2);
  expect(press("terminal", NEXT_PARENT)).toBe(true);
  expect(press("terminal", { key: "[", code: "BracketLeft" })).toBe(true);
  expect(parent.mock.calls).toEqual([[1], [-1]]);
});

it("steps from a terminal too with keys the person chose", async () => {
  await act(async () => { await saveShortcuts({ "cycle-chat-tabs.2": { keys: "⌃⌘J", code: "KeyJ" } }); });
  expect(press("terminal", { key: "j", code: "KeyJ", ctrlKey: true })).toBe(true);
  expect(tab).toHaveBeenCalledExactlyOnceWith(1);
  expect(press("composer", NEXT_TAB)).toBe(false);
});
