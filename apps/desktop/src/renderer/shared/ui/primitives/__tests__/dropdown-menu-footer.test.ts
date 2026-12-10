// @vitest-environment jsdom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../dropdown-menu";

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

const add = vi.fn();
const classes = (node: Element | null | undefined) => (node?.getAttribute("class") ?? "").split(/\s+/);
const Nothing = () => null;
function render(rows: string[], nothing = false) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      createElement(
        DropdownMenu,
        { open: true },
        createElement(DropdownMenuTrigger, null, "Choose"),
        createElement(
          DropdownMenuContent,
          {
            footer: createElement(
              Fragment,
              null,
              createElement(DropdownMenuItem, { onSelect: add }, "Add repository"),
              createElement(DropdownMenuItem, null, "Manage"),
            ),
          },
          nothing ? createElement(Nothing) : rows.map(row => createElement(DropdownMenuItem, { key: row }, row)),
        ),
      ),
    );
  });
  return document.querySelector<HTMLElement>('[role="menu"]')!;
}

const item = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent === name)!;
// Radix moves roving focus on the next task.
const press = (key: string) =>
  act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
const focused = () => document.activeElement?.textContent;

describe("a dropdown menu footer", () => {
  it("stays outside the scrolling rows, after a separator", () => {
    const menu = render(["alpha", "beta"]);
    const scroller = menu.querySelector<HTMLElement>('[data-slot="dropdown-menu-rows"]')!;
    const footer = menu.querySelector<HTMLElement>('[data-slot="dropdown-menu-footer"]')!;
    expect(scroller.textContent).toBe("alphabeta");
    expect(footer.getAttribute("role")).toBe("group");
    expect(footer.textContent).toBe("Add repositoryManage");
    expect(scroller.contains(footer)).toBe(false);
    const separator = footer.previousElementSibling;
    expect(separator?.getAttribute("role")).toBe("separator");
    // Rows and footer carry the inset and reserve the same scrollbar slot, so
    // the scrollbar sits on the border and highlights line up; the surface
    // scrolls only when even the footer does not fit.
    expect(classes(menu)).not.toContain("p-1");
    expect(classes(menu)).toContain("overflow-y-auto");
    const part = ["py-1", "pl-1", "[scrollbar-gutter:stable]"];
    expect(classes(scroller)).toEqual(expect.arrayContaining([...part, "min-h-0", "overflow-y-auto"]));
    expect(classes(footer)).toEqual(expect.arrayContaining([...part, "shrink-0"]));
    expect(classes(separator)).not.toContain("-mx-1");
    expect(classes(separator)).not.toContain("my-1");
  });

  it("hides the rows and separator when a row component renders nothing", () => {
    const menu = render([], true);
    const scroller = menu.querySelector('[data-slot="dropdown-menu-rows"]')!;
    expect(scroller.matches(":empty")).toBe(true);
    expect(classes(scroller)).toEqual(expect.arrayContaining(["peer", "empty:hidden"]));
    expect(classes(scroller.nextElementSibling)).toContain("peer-empty:hidden");
  });

  it("shows only the footer for an empty list", () => {
    const menu = render([]);
    expect(menu.querySelector('[data-slot="dropdown-menu-rows"]')).toBeNull();
    expect(menu.querySelector('[role="separator"]')).toBeNull();
    expect([...menu.querySelectorAll('[role="menuitem"]')].map(node => node.textContent)).toEqual(["Add repository", "Manage"]);
  });

  it("moves between the last row and the footer with arrow keys, Home and End", async () => {
    render(["alpha", "beta"]);
    act(() => item("beta").focus());
    await press("ArrowDown");
    expect(focused()).toBe("Add repository");
    await press("ArrowDown");
    expect(focused()).toBe("Manage");
    await press("ArrowUp");
    await press("ArrowUp");
    expect(focused()).toBe("beta");
    await press("End");
    expect(focused()).toBe("Manage");
    await press("Home");
    expect(focused()).toBe("alpha");
  });

  it("reaches footer actions by typeahead and runs them", async () => {
    render(["alpha", "beta"]);
    act(() => item("alpha").focus());
    await press("a");
    expect(focused()).toBe("Add repository");
    await press("Enter");
    expect(add).toHaveBeenCalledTimes(1);
  });
});
