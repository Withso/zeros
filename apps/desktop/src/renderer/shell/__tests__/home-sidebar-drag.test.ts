// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { appSidebarDragBounds, appSidebarWidthCss } from "../app-sidebar-width";
import { getHomeSidebarWidthForTests, resetHomeSidebarWidthForTests, useHomeSidebarWidth } from "../home-sidebar-width";
import { useHomeSidebarResizeDrag } from "../use-home-sidebar-drag";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps a drag inside the column's floor and window cap", () => {
  expect(appSidebarDragBounds(220, 1400)).toEqual({ min: 220, max: 420 });
  // The resource summary's 280 floor.
  expect(appSidebarDragBounds(280, 1400)).toEqual({ min: 280, max: 420 });
  // A narrow window caps the column at 100vw − 620.
  expect(appSidebarDragBounds(220, 900)).toEqual({ min: 220, max: 280 });
  expect(appSidebarDragBounds(280, 840)).toEqual({ min: 220, max: 220 });
  expect(appSidebarDragBounds(280, 880)).toEqual({ min: 260, max: 260 });
});

/** jsdom's CSS parser rewrites clamp(); compare through the same parser. */
function parsed(property: "width" | "minWidth", value: string): string {
  const probe = document.createElement("div");
  probe.style[property] = value;
  return probe.style[property];
}

let host: HTMLDivElement;
let root: Root;

/** Renders the committed width the way ShellFrame and AppSidebar do,
 * through the production floor and window cap. */
function Column({ minPx }: { minPx: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const widthCss = appSidebarWidthCss(useHomeSidebarWidth(), minPx);
  const onPointerDown = useHomeSidebarResizeDrag(ref, undefined, minPx, 48, widthCss);
  return createElement("div", null,
    createElement("div", { "data-window-controls": "", style: { minWidth: `calc(48px + ${widthCss})` } }),
    createElement("div", { ref, "data-column": widthCss, style: { width: widthCss } }),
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
  // React renders the commit: the column stays where the drag left it.
  expect(column.style.width).toBe(parsed("width", appSidebarWidthCss(280, 280)));
  expect(segment.style.minWidth).toBe(parsed("minWidth", `calc(48px + ${appSidebarWidthCss(280, 280)})`));
});

it("renders a saved width below the floor at the floor", () => {
  const { column } = mount(280);
  // Saved 256, floor 280: the clamp holds the column at 280 before any drag.
  expect(getHomeSidebarWidthForTests()).toBe(256);
  expect(column.style.width).toBe(parsed("width", appSidebarWidthCss(256, 280)));
  expect(column.dataset.column).toBe("clamp(220px, 280px, calc(100vw - 620px))");
});

it("does not replace the saved width when the narrow window gives a drag no room", () => {
  vi.stubGlobal("innerWidth", 840);
  const { handle } = mount(280);
  pointer(handle, "pointerdown", 48 + 220);
  pointer(window, "pointermove", 48 + 290);
  pointer(window, "pointerup", 48 + 290);
  expect(getHomeSidebarWidthForTests()).toBe(256);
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
  expect(column.style.width).toBe(parsed("width", appSidebarWidthCss(330, 220)));
  expect(segment.style.minWidth).toBe(parsed("minWidth", `calc(48px + ${appSidebarWidthCss(330, 220)})`));
});

it("a click without travel leaves the width and the segment as React has them", () => {
  const { column, handle, segment } = mount(220);
  pointer(handle, "pointerdown", 48 + 256);
  pointer(window, "pointerup", 48 + 257);
  expect(getHomeSidebarWidthForTests()).toBe(256);
  expect(column.style.width).toBe(parsed("width", appSidebarWidthCss(256, 220)));
  expect(segment.style.minWidth).toBe(parsed("minWidth", `calc(48px + ${appSidebarWidthCss(256, 220)})`));
});

it("an earlier drag's easing restore does not land during a later drag", () => {
  const { handle, segment } = mount(220);
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  pointer(handle, "pointerdown", 48 + 256);
  pointer(window, "pointermove", 48 + 300);
  pointer(window, "pointerup", 48 + 300);
  // A second drag starts before the first restore's two frames run.
  pointer(handle, "pointerdown", 48 + 300);
  while (frames.length) frames.shift()?.(0);
  expect(segment.style.transition).toBe("none");
  pointer(window, "pointerup", 48 + 300);
  while (frames.length) frames.shift()?.(0);
  expect(segment.style.transition).toBe("");
});
