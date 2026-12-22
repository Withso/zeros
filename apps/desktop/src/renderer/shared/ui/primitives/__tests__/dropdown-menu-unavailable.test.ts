// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../dropdown-menu";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "../context-menu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function render(rows: ReactElement[]) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onOpenChange = vi.fn();
  act(() => {
    root!.render(
      createElement(
        DropdownMenu,
        { open: true, onOpenChange },
        createElement(DropdownMenuTrigger, null, "More"),
        createElement(
          DropdownMenuContent,
          null,
          ...rows,
        ),
      ),
    );
  });
  return { menu: document.querySelector<HTMLElement>('[role="menu"]')!, onOpenChange };
}
const row = (menu: HTMLElement, text: string) =>
  [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(node => node.textContent?.includes(text))!;
// Radix selects a row on click (pointerup only shortcuts a press-and-drag).
const click = (node: HTMLElement) => act(() => {
  node.click();
});

describe("unavailable menu rows", () => {
  it("dims the row, keeps the reason out of the menu, and does nothing on select", () => {
    const onClick = vi.fn();
    const onSelect = vi.fn();
    const { menu, onOpenChange } = render([
      createElement(DropdownMenuItem, { onClick, onSelect, disabledReason: "Not available for workspace previews" }, "Open in a separate window"),
      createElement(DropdownMenuItem, null, "Reload"),
    ]);
    const unavailable = row(menu, "Open in a separate window");
    expect(unavailable.getAttribute("aria-disabled")).toBe("true");
    expect(unavailable.hasAttribute("data-unavailable")).toBe(true);
    expect(unavailable.className).toContain("aria-disabled:opacity-50");
    // The reason is tooltip-only: not a row of the menu.
    expect(menu.textContent).not.toContain("Not available for workspace previews");
    click(unavailable);
    expect(onClick).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(row(menu, "Reload").hasAttribute("aria-disabled")).toBe(false);
  });

  it("runs the row normally once it has no reason", () => {
    const onClick = vi.fn();
    const { menu } = render([createElement(DropdownMenuItem, { onClick, disabledReason: null }, "Open DevTools")]);
    click(row(menu, "Open DevTools"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("does the same in a right-click menu", () => {
    const onSelect = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(createElement(ContextMenu, null, createElement(ContextMenuTrigger, null, "Workspace"),
      createElement(ContextMenuContent, null,
        createElement(ContextMenuItem, { onSelect, disabledReason: "Connect to that computer first." }, "Share…"), createElement(ContextMenuItem, { onSelect }, "Rename")))));
    act(() => { host!.querySelector("span, [data-state]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!, share = row(menu, "Share…");
    expect([share.getAttribute("aria-disabled"), menu.textContent]).toEqual(["true", "Share…Rename"]);
    click(share);
    expect(onSelect).not.toHaveBeenCalled();
    click(row(menu, "Rename"));
    expect(onSelect).toHaveBeenCalledOnce();
  });
});
