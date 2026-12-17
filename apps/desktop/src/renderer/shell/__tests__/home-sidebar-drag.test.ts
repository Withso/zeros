// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { appSidebarDragBounds } from "../app-sidebar-width";
import { getHomeSidebarWidthForTests, resetHomeSidebarWidthForTests } from "../home-sidebar-width";
import { useHomeSidebarResizeDrag } from "../use-home-sidebar-drag";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps a drag inside the column's floor and window cap", () => {
  expect(appSidebarDragBounds(220, 1400)).toEqual({ min: 220, max: 420 });
  // The resource summary's 280 floor.
  expect(appSidebarDragBounds(280, 1400)).toEqual({ min: 280, max: 420 });
  // A narrow window caps the column at 100vw − 620.
  expect(appSidebarDragBounds(220, 900)).toEqual({ min: 220, max: 280 });
  expect(appSidebarDragBounds(280, 840)).toEqual({ min: 280, max: 280 });
});

let host: HTMLDivElement;
let root: Root;

function Column({ minPx }: { minPx: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const onPointerDown = useHomeSidebarResizeDrag(ref, undefined, minPx, 48);
  return createElement("div", null,
    createElement("div", { "data-window-controls": "", style: { minWidth: "calc(48px + 256px)" } }),
    createElement("div", { ref, "data-column": "", style: { width: "256px" } }),
    createElement("div", { "data-handle": "", onPointerDown }));
}

function pointer(target: EventTarget, type: string, clientX: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
  Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
  act(() => { target.dispatchEvent(event); });
}

beforeEach(() => {
  resetHomeSidebarWidthForTests();
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("innerWidth", 1400);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function mount(minPx: number) {
  act(() => root.render(createElement(Column, { minPx })));
  const column = host.querySelector<HTMLElement>("[data-column]")!;
  column.getBoundingClientRect = () => ({ left: 48 }) as DOMRect;
  const handle = host.querySelector<HTMLElement>("[data-handle]")!;
  handle.setPointerCapture = () => {};
  handle.hasPointerCapture = () => false;
  return { column, handle, segment: host.querySelector<HTMLElement>("[data-window-controls]")! };
}

it("never shows a width below the live floor, so release does not snap back", () => {
  const { column, handle, segment } = mount(280);
  pointer(handle, "pointerdown", 48 + 300);
  pointer(window, "pointermove", 48 + 240);
  // A flushed frame on release paints the clamped width first.
  pointer(window, "pointerup", 48 + 240);
  expect(getHomeSidebarWidthForTests()).toBe(280);
  // The inline styles go back to React's, which then renders the commit.
  expect(column.style.width).toBe("256px");
  expect(segment.style.minWidth).toBe("calc(48px + 256px)");
});

it("moves the title bar segment with the column while dragging", () => {
  const { column, handle, segment } = mount(220);
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  pointer(handle, "pointerdown", 48 + 256);
  pointer(window, "pointermove", 48 + 330);
  frames.shift()?.(0);
  expect(column.style.width).toBe("330px");
  expect(segment.style.minWidth).toBe("378px");
  pointer(window, "pointerup", 48 + 330);
  expect(getHomeSidebarWidthForTests()).toBe(330);
  expect(segment.style.minWidth).toBe("calc(48px + 256px)");
});
