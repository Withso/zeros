// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { Command, CommandItem, CommandList } from "../command";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "../dropdown-menu";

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
const mount = (element: ReturnType<typeof createElement>) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
};
const classes = (node: Element | null | undefined) => (node?.getAttribute("class") ?? "").split(/\s+/);

const radioMenu = (indicator?: "check" | "selected") => createElement(
  DropdownMenu, { open: true },
  createElement(DropdownMenuTrigger, null, "View"),
  createElement(DropdownMenuContent, null,
    createElement(DropdownMenuRadioGroup, { value: "a" },
      createElement(DropdownMenuRadioItem, { value: "a", indicator }, "A"),
      createElement(DropdownMenuRadioItem, { value: "b", indicator }, "B"))),
);

describe("the current choice in a menu", () => {
  it("is a check at the row's end by default", () => {
    mount(radioMenu());
    const [current] = document.querySelectorAll('[role="menuitemradio"]');
    expect(current!.getAttribute("aria-checked")).toBe("true");
    expect(current!.querySelector("svg")).not.toBeNull();
  });

  it("is the selected fill without a tick when the trigger names it", () => {
    mount(radioMenu("selected"));
    const [current, other] = document.querySelectorAll('[role="menuitemradio"]');
    // Still a radio for assistive technology, but nothing drawn at the end.
    expect(current!.getAttribute("aria-checked")).toBe("true");
    expect(current!.getAttribute("data-state")).toBe("checked");
    expect(document.querySelectorAll('[role="menuitemradio"] svg')).toHaveLength(0);
    expect(classes(current)).toContain("data-[state=checked]:bg-selected-bg");
    expect(classes(current)).not.toContain("pr-8");
    expect(other!.getAttribute("data-state")).toBe("unchecked");
  });

  it("marks a Command row as current without a check", () => {
    mount(createElement(Command, null, createElement(CommandList, null,
      createElement(CommandItem, { value: "app", current: true }, "acme/app"),
      createElement(CommandItem, { value: "site" }, "acme/site"))));
    const [current, other] = document.querySelectorAll('[data-slot="command-item"]');
    expect(current!.getAttribute("data-current")).toBe("true");
    expect(current!.getAttribute("aria-current")).toBe("true");
    expect(classes(current)).toContain("data-[current=true]:bg-selected-bg");
    expect(other!.hasAttribute("data-current")).toBe(false);
    expect(current!.querySelector("svg")).toBeNull();
  });
});
