// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  COMPOSER_EDITOR_MAX_HEIGHT_VAR,
  COMPOSER_EDITOR_MIN_HEIGHT_VAR,
  clampComposerEditorMaxHeight,
  getComposerEditorMaxHeight,
  setComposerEditorMaxHeight,
} from "../composer-editor/composer-editor-height";
import { ComposerResizeEdge } from "../composer-resize-edge";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const STORAGE_KEY = "zeros:composer-editor-max-height:v1";

const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!;
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  // jsdom has no layout: the pane is 1,000px tall from its first render.
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get(this: Element) { return this.hasAttribute("data-composer-pane") ? 1_000 : 0; },
  });
});
afterAll(() => { Object.defineProperty(Element.prototype, "clientHeight", clientHeight); });

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  setComposerEditorMaxHeight(null);
  vi.unstubAllGlobals();
});

describe("composer editor height", () => {
  it("stays between the 200px default and half the pane", () => {
    expect(clampComposerEditorMaxHeight(120, 1_000)).toBe(200);
    expect(clampComposerEditorMaxHeight(320, 1_000)).toBe(320);
    expect(clampComposerEditorMaxHeight(900, 1_000)).toBe(500);
    // A short pane never pushes the cap below today's default.
    expect(clampComposerEditorMaxHeight(900, 300)).toBe(200);
  });

  it("is saved on this device and cleared by a reset", () => {
    setComposerEditorMaxHeight(360);
    expect(localStorage.getItem(STORAGE_KEY)).toBe("360");
    setComposerEditorMaxHeight(null);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(getComposerEditorMaxHeight()).toBeNull();
  });
});

function Composer({ enabled = true }: { enabled?: boolean }) {
  return createElement("div", { "data-composer-pane": "" },
    createElement("div", { "data-card": "" },
      createElement(ComposerResizeEdge, { enabled }),
      createElement("div", { className: "composer-pm" })));
}

function mount(enabled = true) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(createElement(Composer, { enabled })));
  const editor = host.querySelector<HTMLElement>(".composer-pm")!;
  editor.getBoundingClientRect = () => ({ height: 200 }) as DOMRect;
  return { card: host.querySelector<HTMLElement>("[data-card]")!, editor, edge: host.querySelector<HTMLElement>("[data-composer-resize-edge]") };
}

function pointer(target: EventTarget, type: string, clientY: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY, button: 0 });
  Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
  act(() => { target.dispatchEvent(event); });
}

describe("the composer's resize edge", () => {
  it("drags the editor's cap taller and keeps it within half the pane", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const { card, editor, edge } = mount();
    expect(edge?.getAttribute("role")).toBe("separator");
    pointer(edge!, "pointerdown", 600);
    pointer(window, "pointermove", 450);
    pointer(window, "pointerup", 450);
    expect(getComposerEditorMaxHeight()).toBe(350);
    expect(card.style.getPropertyValue(COMPOSER_EDITOR_MAX_HEIGHT_VAR)).toBe("350px");
    // The editor holds the dropped height: a short draft does not snap back.
    expect(card.style.getPropertyValue(COMPOSER_EDITOR_MIN_HEIGHT_VAR)).toBe("350px");
    expect(editor.style.minHeight).toBe("");

    pointer(edge!, "pointerdown", 600);
    pointer(window, "pointermove", 0);
    pointer(window, "pointerup", 0);
    expect(getComposerEditorMaxHeight()).toBe(500);
  });

  it("keeps a short draft at the 200px floor when dragged there", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const { card, editor, edge } = mount();
    editor.getBoundingClientRect = () => ({ height: 40 }) as DOMRect;
    pointer(edge!, "pointerdown", 600);
    pointer(window, "pointermove", 560);
    pointer(window, "pointerup", 560);
    expect(getComposerEditorMaxHeight()).toBe(200);
    expect(card.style.getPropertyValue(COMPOSER_EDITOR_MIN_HEIGHT_VAR)).toBe("200px");
  });

  it("resets to the default on double-click", () => {
    setComposerEditorMaxHeight(420);
    const { card, edge } = mount();
    expect(card.style.getPropertyValue(COMPOSER_EDITOR_MAX_HEIGHT_VAR)).toBe("420px");
    act(() => { edge!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(getComposerEditorMaxHeight()).toBeNull();
    expect(card.style.getPropertyValue(COMPOSER_EDITOR_MAX_HEIGHT_VAR)).toBe("");
    expect(card.style.getPropertyValue(COMPOSER_EDITOR_MIN_HEIGHT_VAR)).toBe("");
  });

  it("a click without travel commits nothing", () => {
    const { edge } = mount();
    pointer(edge!, "pointerdown", 600);
    pointer(window, "pointerup", 601);
    expect(getComposerEditorMaxHeight()).toBeNull();
  });

  it("has no edge while the composer is inactive", () => {
    expect(mount(false).edge).toBeNull();
  });
});
