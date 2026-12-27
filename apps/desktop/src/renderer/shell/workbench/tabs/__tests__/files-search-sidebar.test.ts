// @vitest-environment jsdom
import { act, createElement, forwardRef, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { onTextSearchRequest } from "../../../palette-requests";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const tree = vi.hoisted(() => ({ setSearch: vi.fn(), focusNextSearchMatch: vi.fn(), focusPreviousSearchMatch: vi.fn(), found: (_: boolean) => {} }));
vi.mock("../workspace-file-tree", () => ({
  WorkspaceFileTree: forwardRef(function Tree(props: { onSearchFound: (found: boolean) => void }, ref) {
    tree.found = props.onSearchFound;
    useImperativeHandle(ref, () => tree);
    return createElement("div", { "data-tree": "" });
  }),
}));
const { FilesSearchSidebar } = await import("../files-search-sidebar");

let root: Root, host: HTMLElement;
const asked = vi.fn(), onClose = vi.fn();
let stop: () => void;
const show = (cwd: string) => act(() => root.render(createElement(FilesSearchSidebar, { cwd, reloadKey: 0, onOpenFile: () => {}, onOpenInNewTab: () => {}, onClose })));
const field = () => host.querySelector("input")!;
const type = (text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const press = (key: string, init: KeyboardEventInit = {}) => act(() => { field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });
const offer = () => [...host.querySelectorAll("button")].find(({ textContent }) => textContent?.startsWith("Search text in files"));
const shownTree = () => host.querySelector("[data-tree]")?.closest(".hidden") === null;

beforeEach(() => {
  vi.clearAllMocks();
  stop = onTextSearchRequest(asked);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  stop();
});

it("goes through the files that have the name", () => {
  show("/repo");
  type("session");
  act(() => tree.found(true));
  press("Enter");
  press("Enter", { shiftKey: true });
  expect([tree.focusNextSearchMatch.mock.calls.length, tree.focusPreviousSearchMatch.mock.calls.length, asked.mock.calls.length]).toEqual([1, 1, 0]);
  expect([offer(), shownTree()]).toEqual([undefined, true]);
});

it("offers to look in the text when no file has the name", () => {
  show("/repo");
  type(" cookie ");
  act(() => tree.found(false));
  expect(host.textContent).toContain("No file has this name");
  expect(offer()!.textContent).toBe("Search text in files for “cookie”⇧⌘F");
  expect(shownTree()).toBe(false);
  press("Enter", { isComposing: true });
  expect(asked).not.toHaveBeenCalled();
  press("Enter");
  act(() => offer()!.click());
  expect(asked.mock.calls).toEqual([["cookie"], ["cookie"]]);
  // The tree stays, so the next letter can find something again.
  type("co");
  act(() => tree.found(true));
  expect([offer(), shownTree()]).toEqual([undefined, true]);
  type("");
  expect(host.querySelector("[data-tree]")).toBeNull();
});

it("says nothing about the next word before the files were looked through", () => {
  show("/repo");
  for (const clear of [() => press("Escape"), () => type(" ")]) {
    type("absent");
    act(() => tree.found(false));
    expect(offer()).toBeDefined();
    clear();
    type("w");
    expect(host.textContent).not.toContain("No file has this name");
  }
});

it("only says so where the text can't be searched yet", () => {
  const ids = "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  show(`cloud://${ids}`);
  type("cookie");
  act(() => tree.found(false));
  expect(offer()).toBeDefined();
  show(`remote://${ids}`);
  expect(host.textContent).toContain("No file has this name");
  expect(offer()).toBeUndefined();
  press("Enter");
  expect(asked).not.toHaveBeenCalled();
});
