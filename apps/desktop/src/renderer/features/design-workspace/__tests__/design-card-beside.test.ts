// @vitest-environment jsdom

import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Popover, PopoverTrigger } from "../../../shared/ui/primitives";
import { DesignBesideCards, hasDesignListOpen } from "../design-card-beside";
import { DesignCardContext, DesignPropertyPopover } from "../design-inspector-kit";
import { useDesignWorkspaceUiStore } from "../state/design-workspace-ui";

const WORKSPACE = "ws_beside";
let host: HTMLDivElement;
let root: Root;
const removed = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("PointerEvent", MouseEvent);
  vi.stubGlobal("CSS", { escape: (id: string) => id.replace(/[^\w-]/g, "\\$&") });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  removed.mockClear();
  vi.unstubAllGlobals();
});

const editor = (title: string, body: ReactNode) =>
  createElement(Popover, null,
    createElement(PopoverTrigger, null, `Edit ${title}`),
    createElement(DesignPropertyPopover, { title, onRemove: removed }, body));

/** A Design surface with the style card, or with today's panel. */
const show = (calm: boolean) => act(async () => root.render(
  createElement("section", { "data-design-workspace-surface": "" },
    createElement("div", { "data-design-canvas-viewport": "", tabIndex: 0 }),
    createElement("aside", { "data-design-card": calm ? "style" : undefined },
      createElement("header", { "data-design-card-head": "" }, "Frame"),
      createElement(DesignCardContext.Provider, { value: calm ? "card" : false },
        createElement(DesignBesideCards, { workspaceId: calm ? WORKSPACE : null,
          children: createElement("div", { "data-rows": "" },
            editor("Shadow", createElement("div", null, createElement("input"), editor("Shadow color", "picker"))),
            editor("Fill", "fill")) }))))));
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const down = async (target: Element, init: MouseEventInit = {}) => {
  await act(async () => void target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, ...init })));
  await settle();
};
const press = async (name: string) => {
  const button = [...document.querySelectorAll("button")].find((element) => element.textContent === name || element.getAttribute("aria-label") === name)!;
  await down(button);
  await act(async () => button.click());
  await settle();
};
const escape = async () => {
  await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  await settle();
};
const cards = () => [...document.querySelectorAll<HTMLElement>('[data-design-card="beside"]')];
const names = () => cards().map((card) => card.getAttribute("aria-label"));
const canvas = () => document.querySelector<HTMLElement>("[data-design-canvas-viewport]")!;
const style = () => document.querySelector<HTMLElement>('[data-design-card="style"]')!;

describe("what a row of the style card opens", () => {
  it("is a card of its own in the same tree, and the rows stay", async () => {
    await show(true);
    await press("Edit Shadow");
    expect(names()).toEqual(["Shadow"]);
    expect(style().contains(cards()[0]!)).toBe(true);
    expect(host.querySelector("[data-rows] button")).not.toBeNull();
    await press("Close");
    expect(names()).toEqual([]);
  });

  it("can open one more, and they close one at a time", async () => {
    await show(true);
    await press("Edit Shadow");
    await press("Edit Shadow color");
    expect(names()).toEqual(["Shadow", "Shadow color"]);
    await down(cards()[1]!);
    expect(names()).toEqual(["Shadow", "Shadow color"]);
    await escape();
    expect(names()).toEqual(["Shadow"]);
    await press("Edit Shadow color");
    await down(cards()[0]!.querySelector("input")!);
    expect(names()).toEqual(["Shadow"]);
  });

  it("makes way for the card of another row", async () => {
    await show(true);
    await press("Edit Shadow");
    await press("Edit Fill");
    expect(names()).toEqual(["Fill"]);
  });

  it("closes with a press outside, but not while cards or the canvas are only moved", async () => {
    await show(true);
    await press("Edit Shadow");
    await down(style().querySelector("[data-design-card-head]")!);
    await down(canvas(), { button: 1 });
    canvas().classList.add("cursor-grab");
    await down(canvas());
    await act(async () => canvas().focus());
    await settle();
    expect(names()).toEqual(["Shadow"]);
    canvas().classList.remove("cursor-grab");
    await down(canvas());
    expect(names()).toEqual([]);
  });

  it("closes when something else is selected", async () => {
    const { setSelection } = useDesignWorkspaceUiStore.getState();
    act(() => setSelection(WORKSPACE, "home.html", "one"));
    await show(true);
    await press("Edit Shadow");
    act(() => setSelection(WORKSPACE, "home.html", "one"));
    await settle();
    expect(names()).toEqual(["Shadow"]);
    act(() => setSelection(WORKSPACE, "home.html", "two"));
    await settle();
    expect(names()).toEqual([]);
  });

  it("takes the property away and goes", async () => {
    await show(true);
    await press("Edit Shadow");
    await press("Remove shadow");
    expect(removed).toHaveBeenCalledOnce();
    expect(names()).toEqual([]);
  });

  it("goes along with its card, unlike a list, which that stands still for", async () => {
    await show(true);
    await press("Edit Shadow");
    expect(hasDesignListOpen(style())).toBe(false);
    cards()[0]!.querySelector("input")!.setAttribute("aria-expanded", "true");
    expect(hasDesignListOpen(style())).toBe(true);
  });

  it("stays a popover beside today's panel", async () => {
    await show(false);
    await press("Edit Shadow");
    const popover = document.querySelector("[data-design-popover]")!;
    expect(host.contains(popover)).toBe(false);
    expect(popover.querySelector(".zd-popover-title")?.textContent).toBe("Shadow");
    expect(popover.querySelector('[aria-label="Close"], [aria-label="Remove shadow"]')).toBeNull();
  });
});
