// @vitest-environment jsdom
// The path above a change in the chat: at most three lines, and the file name stays whole.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DiffHoverPreview } from "../renderers/diff-hover-preview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@pierre/diffs/react", async original => ({ ...await original<object>(), PatchDiff: () => null }));

const LONG = "apps/storefront/src/features/checkout/components/payment/methods/card/fields/CardNumberField.tsx";
let host: HTMLDivElement, root: Root, letters = 0, resized: () => void = () => {};
const seen = (node: Element): string => [...node.childNodes].map(child => child instanceof HTMLElement ? child.hidden ? "" : seen(child) : child.textContent).join("");
const row = () => host.querySelector("section > div")!;
const path = () => row().querySelector(".line-clamp-3")!;
const show = (file: string, props = {}) => act(() => root.render(createElement(DiffHoverPreview, { path: file, patch: "", showPath: true, embedded: true, ...props })));
beforeEach(() => {
  // A line is 20 px high and holds `letters` letters.
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) { return letters && Math.ceil(seen(this).length / letters) * 20; });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) { return Math.min(60, this.scrollHeight); });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => letters * 7);
  vi.stubGlobal("ResizeObserver", class { constructor(changed: () => void) { resized = changed; } observe() {} disconnect() {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("shows the whole path as long as it needs three lines or less", () => {
  letters = 40;
  show(LONG);
  expect([seen(path()), path().getAttribute("aria-hidden"), row().querySelector(".sr-only")]).toEqual([LONG, null, null]);
});

it("shortens a longer one from its start, and a screen reader still gets all of it", () => {
  letters = 20;
  show(LONG);
  expect(seen(path())).toBe("…/components/payment/methods/card/fields/CardNumberField.tsx");
  expect([path().getAttribute("aria-hidden"), row().querySelector(".sr-only")!.textContent]).toEqual(["true", LONG]);
  // Only the name is left, however narrow it gets.
  letters = 3;
  act(() => resized());
  expect(seen(path())).toBe("…/CardNumberField.tsx");
  letters = 40;
  act(() => resized());
  expect([seen(path()), row().querySelector(".sr-only")]).toEqual([LONG, null]);
});

it("measures again once a chat that was hidden shows, and for another path", () => {
  show(LONG);
  expect(seen(path())).toBe(LONG);
  letters = 20;
  act(() => resized());
  expect(seen(path())).toBe("…/components/payment/methods/card/fields/CardNumberField.tsx");
  show("src/index.ts");
  expect(seen(path())).toBe("src/index.ts");
});

it("leaves the preview on hover as it is: it is where the whole path shows", () => {
  letters = 20;
  show(LONG, { embedded: false, compact: true });
  expect([seen(row()), row().querySelector(".line-clamp-3")]).toEqual([LONG, null]);
});
