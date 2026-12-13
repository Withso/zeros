// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewComposer } from "../review-composer";
import { revealBottomSoon } from "../review-composer-reveal";
import { ReviewDraftStore } from "../review-draft-store";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const restore: Array<() => void> = [];
let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.(); cleanup = null;
  while (restore.length) restore.pop()!();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function stub<T extends object>(target: T, key: PropertyKey, descriptor: PropertyDescriptor) {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, ...descriptor });
  restore.push(() => previous ? Object.defineProperty(target, key, previous) : delete (target as Record<PropertyKey, unknown>)[key]);
}

const lines = () => (document.querySelector("textarea")?.value.split("\n").length ?? 1);

function setup() {
  // A box near the end of a diff: its footer bottom sits at the scroller's
  // bottom (500) and moves down 20px per line of text.
  stub(HTMLElement.prototype, "offsetHeight", { get(this: HTMLElement) { return this.matches("form") ? 100 + lines() * 20 : 0; } });
  const outer = document.body.appendChild(document.createElement("div"));
  outer.style.overflowY = "hidden";
  const scroller = outer.appendChild(document.createElement("div"));
  scroller.style.overflowY = "auto";
  stub(scroller, "getBoundingClientRect", { value: () => ({ top: 0, bottom: 500 }) as DOMRect });
  let formTop = 300;
  stub(HTMLFormElement.prototype, "getBoundingClientRect", { value: () => ({ top: formTop - scroller.scrollTop, bottom: 0 }) as DOMRect });
  stub(HTMLDivElement.prototype, "getBoundingClientRect", { value(this: HTMLElement) {
    return (this.hasAttribute("data-review-composer-footer")
      ? { top: 0, bottom: 480 + lines() * 20 - scroller.scrollTop }
      : { top: 0, bottom: 0 }) as DOMRect;
  } });
  const store = new ReviewDraftStore();
  const root = createRoot(scroller);
  cleanup = () => act(() => root.unmount());
  act(() => root.render(createElement(TooltipProvider, null, createElement(ReviewComposer, {
    store, draftKey: "new:a", label: "Line 12", active: true, onSubmit: async () => {}, onCancel: () => {},
  }))));
  return { store, scroller, outer, textarea: scroller.querySelector("textarea")!, setFormTop: (top: number) => { formTop = top; } };
}

function type(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("review comment box while typing", () => {
  it("moves its own scroller just enough to show the buttons when typing grows it", () => {
    const { scroller, outer, textarea } = setup();
    type(textarea, "first line");
    expect(scroller.scrollTop).toBe(0);
    type(textarea, "first line\nsecond line");
    expect(scroller.scrollTop).toBe(20);
    expect(outer.scrollTop).toBe(0);
  });

  it("never scrolls the box's own top out of view", () => {
    const { scroller, textarea, setFormTop } = setup();
    setFormTop(10);
    type(textarea, "1\n2\n3\n4\n5\n6");
    expect(scroller.scrollTop).toBe(10);
  });

  it("leaves the view alone while the buttons show, and for changes from elsewhere", () => {
    const { store, scroller, textarea } = setup();
    type(textarea, "first line");
    type(textarea, "first line, edited");
    act(() => store.setBody("new:a", "restored\nwith\nmore lines"));
    expect(scroller.scrollTop).toBe(0);
  });

  it("tries again on later frames while a virtualized diff has not made room yet", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.push(callback); return frames.length; });
    const scroller = document.body.appendChild(document.createElement("div"));
    scroller.style.overflowY = "auto";
    const target = scroller.appendChild(document.createElement("div"));
    let room = 0;
    let top = 0;
    stub(scroller, "scrollTop", { get: () => top, set: (value: number) => { top = Math.min(value, room); } });
    stub(scroller, "getBoundingClientRect", { value: () => ({ top: 0, bottom: 500 }) as DOMRect });
    stub(target, "getBoundingClientRect", { value: () => ({ top: 300 - top, bottom: 540 - top }) as DOMRect });
    revealBottomSoon(target);
    expect(top).toBe(0);
    expect(frames).toHaveLength(1);
    room = 1000;
    frames.shift()!(0);
    expect(top).toBe(40);
    expect(frames).toHaveLength(0);
  });
});

describe("review comment box Cancel", () => {
  it.each(["button", "Escape"] as const)("drops the typed text on Cancel (%s)", (how) => {
    const { store, textarea } = setup();
    type(textarea, "Not this one");
    expect(store.getSnapshot("new:a").body).toBe("Not this one");
    if (how === "button") {
      const cancel = [...document.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
      act(() => cancel.click());
    } else {
      act(() => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
    }
    expect(store.getSnapshot("new:a").body).toBe("");
  });
});
