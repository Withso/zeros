// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  StickyTabStripFades,
  stickyStripStepTarget,
  stickyStripWheelDelta,
  useStickyTabStrip,
} from "../use-sticky-tab-strip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TAB_WIDTH = 96;
const KEYS = ["a", "b", "c", "d", "e", "f"];

function Strip() {
  const strip = useStickyTabStrip({ activeKey: null, resetKey: "w", tabCount: KEYS.length, tabAttr: "data-test-tab" });
  return createElement("div", { "data-viewport": "" },
    createElement("div", { ref: strip.navRef, "data-nav": "", ...strip.navProps },
      createElement("div", null, KEYS.map((key) =>
        createElement("div", { key, "data-test-tab": "true", ref: (node: HTMLDivElement | null) => strip.registerTab(key, node) }, key)))),
    createElement(StickyTabStripFades, { fades: strip.fadeRefs }));
}

let host: HTMLDivElement;
let root: Root;
let nav: HTMLDivElement;
let scrollLeft = 0;

beforeEach(() => {
  scrollLeft = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(Strip)));
  nav = host.querySelector<HTMLDivElement>("[data-nav]")!;
  // jsdom has no layout: a 200px strip holding six 96px tabs, 4px apart.
  Object.defineProperties(nav, {
    clientWidth: { value: 200 },
    scrollWidth: { value: 4 + KEYS.length * (TAB_WIDTH + 4) },
    scrollLeft: { get: () => scrollLeft, set: (value: number) => { scrollLeft = value; } },
  });
  nav.scrollTo = vi.fn() as never;
  nav.querySelectorAll<HTMLElement>("[data-test-tab]").forEach((tab, index) => {
    Object.defineProperties(tab, { offsetLeft: { value: 4 + index * (TAB_WIDTH + 4) }, offsetWidth: { value: TAB_WIDTH } });
  });
  act(() => nav.dispatchEvent(new Event("scroll")));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const arrow = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const shown = (label: string) => arrow(label).parentElement!.style.visibility === "inherit";

it("shows an arrow only on an edge that hides tabs", () => {
  expect(shown("Scroll tabs right")).toBe(true);
  expect(shown("Scroll tabs left")).toBe(false);
  scrollLeft = 200;
  act(() => nav.dispatchEvent(new Event("scroll")));
  expect(shown("Scroll tabs left")).toBe(true);
  scrollLeft = nav.scrollWidth - nav.clientWidth;
  act(() => nav.dispatchEvent(new Event("scroll")));
  expect(shown("Scroll tabs right")).toBe(false);
});

it("never forces an arrow visible inside a hidden retained layer", () => {
  // `visible` on a child shows it through an `invisible` ancestor (a
  // retained workspace deck), so a shown arrow inherits instead.
  for (const label of ["Scroll tabs left", "Scroll tabs right"]) {
    expect(arrow(label).parentElement!.style.visibility).not.toBe("visible");
  }
  scrollLeft = 200;
  act(() => nav.dispatchEvent(new Event("scroll")));
  expect(arrow("Scroll tabs left").parentElement!.style.visibility).toBe("inherit");
});

it("reveals the next hidden tab when an arrow is clicked, without taking focus", () => {
  const right = arrow("Scroll tabs right");
  expect(right.tabIndex).toBe(-1);
  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  right.dispatchEvent(press);
  expect(press.defaultPrevented).toBe(true);
  act(() => right.click());
  // Tab b ends at 200; it clears the 20px arrow and 24px fade at 44.
  expect(nav.scrollTo).toHaveBeenCalledWith({ left: 44, behavior: "smooth" });
});

it("scrolls sideways with an up/down mouse wheel", () => {
  const wheel = new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true });
  nav.dispatchEvent(wheel);
  expect(scrollLeft).toBe(120);
  expect(wheel.defaultPrevented).toBe(true);
  const sideways = new WheelEvent("wheel", { deltaX: 40, bubbles: true, cancelable: true });
  nav.dispatchEvent(sideways);
  expect(sideways.defaultPrevented).toBe(false);
  expect(scrollLeft).toBe(120);
});

it("maps wheel units and leaves pinch and sideways gestures alone", () => {
  expect(stickyStripWheelDelta({ deltaX: 0, deltaY: 3, deltaMode: 1, ctrlKey: false }, 200)).toBe(48);
  expect(stickyStripWheelDelta({ deltaX: 0, deltaY: -1, deltaMode: 2, ctrlKey: false }, 200)).toBe(-200);
  expect(stickyStripWheelDelta({ deltaX: 0, deltaY: 10, deltaMode: 0, ctrlKey: true }, 200)).toBe(0);
  expect(stickyStripWheelDelta({ deltaX: 12, deltaY: 4, deltaMode: 0, ctrlKey: false }, 200)).toBe(0);
});

it("steps one tab at a time and stops at either end", () => {
  const tabs = KEYS.map((_, index) => ({ left: 4 + index * (TAB_WIDTH + 4), width: TAB_WIDTH }));
  const base = { scrollWidth: 604, clientWidth: 200, tabs, leftCovered: 44, rightCovered: 44 };
  expect(stickyStripStepTarget({ ...base, direction: 1, scrollLeft: 0 })).toBe(44);
  expect(stickyStripStepTarget({ ...base, direction: 1, scrollLeft: 44 })).toBe(144);
  expect(stickyStripStepTarget({ ...base, direction: 1, scrollLeft: 400 })).toBe(404);
  // Tab d starts at 304, under the left arrow and fade (300 to 344).
  expect(stickyStripStepTarget({ ...base, direction: -1, scrollLeft: 300 })).toBe(260);
  expect(stickyStripStepTarget({ ...base, direction: -1, scrollLeft: 20 })).toBe(0);
});
