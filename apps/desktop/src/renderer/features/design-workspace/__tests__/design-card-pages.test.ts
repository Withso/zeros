// @vitest-environment jsdom

import { act, createElement, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Popover, PopoverPages, PopoverTrigger } from "../../../shared/ui/primitives";
import { DesignCardPagesContext, DesignPropertyPopover } from "../design-inspector-kit";

let host: HTMLDivElement;
let root: Root;
const removed = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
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

function Card({ paged, children }: { paged: boolean; children?: ReactNode }) {
  const [pages, setPages] = useState<HTMLElement | null>(null);
  return createElement(DesignCardPagesContext.Provider, { value: paged ? pages : null },
    paged ? createElement(PopoverPages, { ref: setPages }) : null,
    createElement("div", { "data-rows": "" }, children));
}
const show = (paged: boolean) => act(async () => root.render(createElement(Card, { paged },
  editor("Shadow", createElement("div", null, createElement("input"), editor("Shadow color", "picker"))))));
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const press = async (name: string) => {
  const button = [...document.querySelectorAll("button")].find((element) => element.textContent === name || element.getAttribute("aria-label") === name)!;
  await act(async () => {
    button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    button.click();
  });
  await settle();
};
const pages = () => [...document.querySelectorAll("[data-design-card-page]")].map((page) => page.getAttribute("aria-label"));

describe("what a property of the style card opens", () => {
  it("is a page inside the card, with the way back in its head", async () => {
    await show(true);
    await press("Edit Shadow");
    expect(pages()).toEqual(["Shadow"]);
    expect(host.querySelector("[data-popover-pages] [data-design-card-page] input")).not.toBeNull();
    await press("Back");
    expect(pages()).toEqual([]);
    expect(host.querySelector("[data-popover-pages]")!.childElementCount).toBe(0);
  });

  it("can open one more page and go back one at a time", async () => {
    await show(true);
    await press("Edit Shadow");
    await press("Edit Shadow color");
    expect(pages()).toEqual(["Shadow", "Shadow color"]);
    // The first page is still open under it: a press in the newer one is no press outside.
    await act(async () => void document.querySelectorAll("[data-design-card-page]")[1]!
      .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })));
    await settle();
    expect(pages()).toEqual(["Shadow", "Shadow color"]);
    await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await settle();
    expect(pages()).toEqual(["Shadow"]);
  });

  it("closes with a press outside the card", async () => {
    await show(true);
    await press("Edit Shadow");
    await act(async () => void document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })));
    await settle();
    expect(pages()).toEqual([]);
  });

  it("takes the property away and goes back", async () => {
    await show(true);
    await press("Edit Shadow");
    await press("Remove shadow");
    expect(removed).toHaveBeenCalledOnce();
    expect(pages()).toEqual([]);
  });

  it("stays a popover beside the full panel", async () => {
    await show(false);
    await press("Edit Shadow");
    const popover = document.querySelector("[data-design-popover]")!;
    expect(host.contains(popover)).toBe(false);
    expect(popover.querySelector(".zd-popover-title")?.textContent).toBe("Shadow");
    expect(popover.querySelector('[aria-label="Back"], [aria-label="Remove shadow"]')).toBeNull();
  });
});
