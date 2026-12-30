// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudGithubPrScope } from "../../../platform/cloud-github-pr-scope";
import { reviewSelectionKey } from "../review-annotations";
import { ReviewComposer } from "../review-composer";
import { revealBottomSoon } from "../review-composer-reveal";
import { resetReviewDraftPersistenceForTests, reviewDraftPersistence } from "../review-draft-persistence";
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

function setup(store = new ReviewDraftStore(), mentionCwd?: string, draftKey = "new:a") {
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
  const onCancel = vi.fn();
  const root = createRoot(scroller);
  cleanup = () => act(() => root.unmount());
  act(() => root.render(createElement(TooltipProvider, null, createElement(ReviewComposer, {
    store, draftKey, label: "Line 12", active: true, onSubmit: async () => {}, onCancel, mentionCwd,
  }))));
  return { store, onCancel, scroller, outer, textarea: scroller.querySelector("textarea")!, setFormTop: (top: number) => { formTop = top; } };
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

function escape(textarea: HTMLTextAreaElement) {
  act(() => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
}

describe("closing a review comment", () => {
  afterEach(() => {
    resetReviewDraftPersistenceForTests();
    window.localStorage.clear();
  });

  it.each([
    "/personal",
    "/organization",
    "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
  ])("keeps the draft on Escape across a restart (%s)", (owner) => {
    const open = (target: string) => new ReviewDraftStore(
      undefined, reviewDraftPersistence(JSON.stringify([target, cloudGithubPrScope(target)])),
    );
    const line = (revision: string) => `new:${reviewSelectionKey({
      itemId: "a.ts", mode: "composer",
      anchor: { path: "a.ts", side: "new", startLine: 7, endLine: 7, revision },
    })}`;
    const { textarea, onCancel } = setup(open(owner), undefined, line("v1"));
    const body = "First line\n  Still typing ";
    type(textarea, body);
    escape(textarea);
    expect(onCancel).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("pagehide"));
    resetReviewDraftPersistenceForTests();
    expect(open("other").hasDraft(line("v1"))).toBe(false);
    const restored = open(owner);
    expect(restored.hasDraft(line("v2"))).toBe(false);
    expect(restored.getSnapshot(line("v1")).body).toBe(body);
  });

  it("drops the typed text on Cancel", () => {
    const { store, textarea, onCancel } = setup();
    type(textarea, "Not this one");
    const cancel = [...document.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
    act(() => cancel.click());
    expect(onCancel).toHaveBeenCalledOnce();
    expect(store.hasDraft("new:a")).toBe(false);
  });

  it("drops a blank draft on Escape", () => {
    const { store, textarea, onCancel } = setup();
    type(textarea, "   ");
    escape(textarea);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(store.hasDraft("new:a")).toBe(false);
  });

  it("closes only the mention list on the first Escape", () => {
    const { textarea, onCancel } = setup(undefined, "/personal");
    type(textarea, "See @");
    expect(document.querySelector("[data-review-mentions]")).not.toBeNull();
    escape(textarea);
    expect(document.querySelector("[data-review-mentions]")).toBeNull();
    expect(onCancel).not.toHaveBeenCalled();
    escape(textarea);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(textarea.value).toBe("See @");
  });

  it("ignores Escape while sending", async () => {
    const { store, textarea, onCancel } = setup();
    type(textarea, "Sending");
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    act(() => { void store.submit("new:a", () => pending); });
    escape(textarea);
    expect(onCancel).not.toHaveBeenCalled();
    expect(textarea.value).toBe("Sending");
    await act(async () => finish());
  });
});
