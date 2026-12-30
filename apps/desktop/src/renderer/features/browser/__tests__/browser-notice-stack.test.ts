// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BrowserNoticeStack } from "../browser-notice-stack";
import {
  browserNoticeConversationHost,
  browserNoticeTabHost,
  browserNotices,
  closeBrowserNotice,
  dismissBrowserNotice,
  resetBrowserNoticesForTests,
  showBrowserNotice,
  useBrowserNotice,
  useBrowserNoticeInset,
  useBrowserNoticeLayout,
  type BrowserNotice,
} from "../browser-notice-store";

const h = React.createElement;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (!("ResizeObserver" in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
}

const TAB = browserNoticeTabHost("/work/web", "tab-1");
const CHAT = browserNoticeConversationHost("conversation-1");
const notice = (id: string, extra: Partial<BrowserNotice> = {}): BrowserNotice => ({
  id,
  tone: "neutral",
  title: `Notice ${id}`,
  ...extra,
});

describe("a full tab", () => {
  it("keeps a card that waits for an answer, however many come after it", () => {
    showBrowserNotice(TAB, notice("question", { asks: true }));
    for (let index = 0; index < 40; index += 1) showBrowserNotice(TAB, notice(`done-${index}`));
    const ids = browserNotices(TAB).map(({ id }) => id);
    expect(ids).toHaveLength(20);
    expect(ids).toContain("question");
    expect(ids).toContain("done-39");
    for (let index = 0; index < 80; index += 1) showBrowserNotice(browserNoticeTabHost("/work/web", `other-${index}`), notice("done"));
    expect(browserNotices(TAB).map(({ id }) => id)).toContain("question");
  });
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const mount = (element: React.ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
  return host;
};
const cards = (view: HTMLElement) =>
  [...view.querySelectorAll<HTMLElement>("[data-browser-notice]")].map((card) =>
    card.getAttribute("data-browser-notice"),
  );

beforeEach(() => resetBrowserNoticesForTests());
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
});

describe("browser notice store", () => {
  it("dedupes by id, keeping the card where it is", () => {
    showBrowserNotice(TAB, notice("a"));
    showBrowserNotice(TAB, notice("b"));
    showBrowserNotice(TAB, notice("a", { title: "Updated" }));
    expect(browserNotices(TAB).map((entry) => [entry.id, entry.title])).toEqual([
      ["a", "Updated"],
      ["b", "Notice b"],
    ]);
    // Showing the same notice again changes nothing a subscriber sees.
    const before = browserNotices(TAB);
    showBrowserNotice(TAB, notice("b"));
    expect(browserNotices(TAB)).toBe(before);
  });

  it("caps each tab at 20 notices, oldest out first", () => {
    for (let index = 0; index < 25; index += 1) showBrowserNotice(TAB, notice(`n${index}`));
    const ids = browserNotices(TAB).map((entry) => entry.id);
    expect(ids).toHaveLength(20);
    expect(ids[0]).toBe("n5");
  });

  it("tells the owner when the person closes a card, not when the owner removes it", () => {
    const onClose = vi.fn();
    showBrowserNotice(TAB, notice("a", { onClose }));
    dismissBrowserNotice(TAB, "a");
    expect(onClose).not.toHaveBeenCalled();
    showBrowserNotice(TAB, notice("a", { onClose }));
    closeBrowserNotice(TAB, "a");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(browserNotices(TAB)).toEqual([]);
  });

  it("keeps a closed declarative notice closed until it is a different notice", () => {
    function Owner({ id }: { id: string }) {
      useBrowserNotice(TAB, notice(id));
      return null;
    }
    mount(h(Owner, { id: "a" }));
    expect(browserNotices(TAB).map((entry) => entry.id)).toEqual(["a"]);
    act(() => closeBrowserNotice(TAB, "a"));
    act(() => root!.render(h(Owner, { id: "a" })));
    expect(browserNotices(TAB)).toEqual([]);
    act(() => root!.render(h(Owner, { id: "b" })));
    expect(browserNotices(TAB).map((entry) => entry.id)).toEqual(["b"]);
    act(() => root!.unmount());
    root = null;
    expect(browserNotices(TAB)).toEqual([]);
  });
});

describe("BrowserNoticeStack", () => {
  it("shows the newest three, newest in front, merging the chat's notices", () => {
    showBrowserNotice(TAB, notice("one"));
    showBrowserNotice(CHAT, notice("two"));
    showBrowserNotice(TAB, notice("three"));
    showBrowserNotice(CHAT, notice("four"));
    const view = mount(h(BrowserNoticeStack, { host: TAB, conversationHost: CHAT }));
    expect(cards(view)).toEqual(["four", "three", "two"]);
    // The column renders bottom-up, so the first card in the DOM is in front.
    expect(view.querySelector('[data-slot="browser-bottom-cards"] > div')?.className).toContain(
      "flex-col-reverse",
    );
    act(() => closeBrowserNotice(CHAT, "four"));
    expect(cards(view)).toEqual(["three", "two", "one"]);
  });

  it("announces errors as alerts and everything else as status", () => {
    showBrowserNotice(TAB, notice("calm", { tone: "ok" }));
    showBrowserNotice(TAB, notice("broken", { tone: "error" }));
    const view = mount(h(BrowserNoticeStack, { host: TAB }));
    const role = (id: string) =>
      view.querySelector(`[data-browser-notice="${id}"] [data-slot="browser-bottom-card"]`)?.getAttribute("role");
    expect(role("broken")).toBe("alert");
    expect(role("calm")).toBe("status");
  });

  it("stacks older cards behind the front one and spreads them on hover or focus", () => {
    showBrowserNotice(TAB, notice("old", { actions: [{ label: "Open", onClick: () => {} }] }));
    showBrowserNotice(TAB, notice("new"));
    let layout: ReturnType<typeof useBrowserNoticeLayout> | null = null;
    function Watch() {
      layout = useBrowserNoticeLayout(TAB);
      return null;
    }
    const view = mount(h(React.Fragment, null, h(BrowserNoticeStack, { host: TAB }), h(Watch)));
    const stack = view.querySelector<HTMLElement>('[data-slot="browser-bottom-cards"]')!;
    const behind = () => view.querySelector<HTMLElement>('[data-browser-notice="old"]')!;
    expect(behind().className).toContain("absolute");
    expect(stack.hasAttribute("data-spread")).toBe(false);
    expect(layout).toMatchObject({ spread: false });
    // jsdom has no PointerEvent; React builds pointerenter from pointerover.
    act(() => {
      stack.firstElementChild!.dispatchEvent(
        new MouseEvent("pointerover", { bubbles: true, relatedTarget: document.body }),
      );
    });
    expect(stack.hasAttribute("data-spread")).toBe(true);
    expect(behind().className).not.toContain("absolute");
    expect(layout).toMatchObject({ spread: true });
    act(() => {
      stack.firstElementChild!.dispatchEvent(
        new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }),
      );
    });
    expect(stack.hasAttribute("data-spread")).toBe(false);
  });

  it("reaches every card and button from the keyboard", () => {
    const run = vi.fn();
    showBrowserNotice(TAB, notice("old", { actions: [{ label: "Reopen", onClick: run }] }));
    showBrowserNotice(TAB, notice("new"));
    const view = mount(h(BrowserNoticeStack, { host: TAB }));
    const reopen = [...view.querySelectorAll("button")].find((button) => button.textContent === "Reopen")!;
    expect(reopen.tabIndex).toBe(0);
    act(() => reopen.focus());
    expect(view.querySelector("[data-spread]")).not.toBeNull();
    act(() => reopen.click());
    expect(run).toHaveBeenCalledTimes(1);
    const closes = view.querySelectorAll('button[aria-label="Dismiss"]');
    expect(closes).toHaveLength(2);
  });

  it("lets feedback leave after its time, but not while the person is on the stack", () => {
    vi.useFakeTimers();
    showBrowserNotice(TAB, notice("saved", { tone: "ok", autoDismissMs: 4_000 }));
    showBrowserNotice(TAB, notice("broken", { tone: "error" }));
    const view = mount(h(BrowserNoticeStack, { host: TAB }));
    act(() => vi.advanceTimersByTime(3_999));
    expect(cards(view)).toContain("saved");
    act(() => vi.advanceTimersByTime(1));
    expect(cards(view)).toEqual(["broken"]);

    showBrowserNotice(TAB, notice("again", { tone: "ok", autoDismissMs: 4_000 }));
    act(() => undefined);
    const close = view.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!;
    act(() => close.focus());
    act(() => vi.advanceTimersByTime(10_000));
    expect(cards(view)).toContain("again");
    // Errors never leave on their own.
    expect(cards(view)).toContain("broken");
  });

  it("does not bring back feedback whose time ran out while its tab was hidden", () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    showBrowserNotice(TAB, notice("saved", { tone: "ok", autoDismissMs: 4_000, onClose }));
    showBrowserNotice(TAB, notice("broken", { tone: "error" }));
    const view = mount(h(BrowserNoticeStack, { host: TAB }));
    act(() => vi.advanceTimersByTime(1_000));
    act(() => root!.render(h(BrowserNoticeStack, { host: TAB, hidden: true })));
    act(() => vi.advanceTimersByTime(10_000));
    act(() => root!.render(h(BrowserNoticeStack, { host: TAB })));
    expect(cards(view)).toEqual(["broken"]);
    expect(browserNotices(TAB).map((entry) => entry.id)).toEqual(["broken"]);
    // Its owner hears it left, as when the card times out in view.
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the rest of a feedback card's time when its tab comes back sooner", () => {
    vi.useFakeTimers();
    showBrowserNotice(TAB, notice("saved", { tone: "ok", autoDismissMs: 4_000 }));
    const view = mount(h(BrowserNoticeStack, { host: TAB }));
    act(() => vi.advanceTimersByTime(1_000));
    act(() => root!.render(h(BrowserNoticeStack, { host: TAB, hidden: true })));
    act(() => vi.advanceTimersByTime(1_000));
    act(() => root!.render(h(BrowserNoticeStack, { host: TAB })));
    act(() => vi.advanceTimersByTime(1_999));
    expect(cards(view)).toEqual(["saved"]);
    act(() => vi.advanceTimersByTime(1));
    expect(cards(view)).toEqual([]);
  });

  it("lets a held feedback card leave once its tab is hidden", () => {
    vi.useFakeTimers();
    showBrowserNotice(TAB, notice("saved", { tone: "ok", autoDismissMs: 4_000 }));
    const view = mount(h(BrowserNoticeStack, { host: TAB }));
    const close = view.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!;
    act(() => close.focus());
    act(() => vi.advanceTimersByTime(10_000));
    expect(cards(view)).toEqual(["saved"]);
    act(() => root!.render(h(BrowserNoticeStack, { host: TAB, hidden: true })));
    act(() => vi.advanceTimersByTime(4_000));
    act(() => root!.render(h(BrowserNoticeStack, { host: TAB })));
    expect(cards(view)).toEqual([]);
  });

  it("starts a waiting feedback card's time only once it shows", () => {
    vi.useFakeTimers();
    showBrowserNotice(TAB, notice("queued", { tone: "ok", autoDismissMs: 4_000 }));
    for (const id of ["a", "b", "c"]) showBrowserNotice(TAB, notice(id, { tone: "error" }));
    const view = mount(h(BrowserNoticeStack, { host: TAB }));
    act(() => vi.advanceTimersByTime(10_000));
    act(() => closeBrowserNotice(TAB, "c"));
    expect(cards(view)).toContain("queued");
    act(() => vi.advanceTimersByTime(3_999));
    expect(cards(view)).toContain("queued");
    act(() => vi.advanceTimersByTime(1));
    expect(cards(view)).not.toContain("queued");
  });

  it("hides with its tab and holds no room while hidden", () => {
    showBrowserNotice(TAB, notice("a"));
    let layout: ReturnType<typeof useBrowserNoticeLayout> | null = null;
    function Watch() {
      layout = useBrowserNoticeLayout(TAB);
      return null;
    }
    const view = mount(h(React.Fragment, null, h(BrowserNoticeStack, { host: TAB, hidden: true }), h(Watch)));
    expect(cards(view)).toEqual([]);
    expect(layout).toEqual({ height: 0, spread: false });
  });

  it("enters with a short rise and fade that reduced motion turns into a fade", () => {
    showBrowserNotice(TAB, notice("a"));
    const view = mount(h(BrowserNoticeStack, { host: TAB }));
    const classes = new Set(view.querySelector('[data-browser-notice="a"]')!.className.split(/\s+/));
    for (const cls of ["animate-in", "fade-in-0", "slide-in-from-bottom-2", "duration-base", "ease-move", "motion-reduce:slide-in-from-bottom-0"]) {
      expect(classes, cls).toContain(cls);
    }
  });

  it("sits above an inset owner such as an agent's pill, and drops back when it goes", () => {
    showBrowserNotice(TAB, notice("a"));
    function Pill({ px }: { px: number | null }) {
      useBrowserNoticeInset(TAB, px);
      return null;
    }
    const render = (px: number | null, other: number | null) =>
      h(React.Fragment, null, h(BrowserNoticeStack, { host: TAB }), h(Pill, { px }), h(Pill, { px: other }));
    const view = mount(render(44, 20));
    const stack = () => view.querySelector<HTMLElement>('[data-slot="browser-bottom-cards"]')!;
    // The largest inset wins: 12px margin plus the pill's room.
    expect(stack().style.bottom).toBe("56px");
    act(() => root!.render(render(null, 20)));
    expect(stack().style.bottom).toBe("32px");
    act(() => root!.render(render(null, null)));
    expect(stack().style.bottom).toBe("");
  });

  it("fades a closed front card out, inert and hidden from assistive tech", () => {
    vi.useFakeTimers();
    showBrowserNotice(TAB, notice("old"));
    showBrowserNotice(TAB, notice("new", { tone: "error" }));
    const view = mount(h(BrowserNoticeStack, { host: TAB }));
    act(() => closeBrowserNotice(TAB, "new"));
    expect(cards(view)).toEqual(["old"]);
    const leaving = view.querySelector<HTMLElement>("[data-browser-notice-leaving]")!;
    expect(leaving.getAttribute("aria-hidden")).toBe("true");
    expect(leaving.hasAttribute("inert")).toBe(true);
    for (const cls of ["animate-out", "fade-out-0", "duration-fast"]) {
      expect(leaving.className, cls).toContain(cls);
    }
    act(() => vi.advanceTimersByTime(200));
    expect(view.querySelector("[data-browser-notice-leaving]")).toBeNull();

    // A card pushed back by a newer one isn't leaving.
    act(() => showBrowserNotice(TAB, notice("newer")));
    expect(view.querySelector("[data-browser-notice-leaving]")).toBeNull();
    // The last card still fades on its own.
    act(() => {
      dismissBrowserNotice(TAB, "newer");
      dismissBrowserNotice(TAB, "old");
    });
    expect(view.querySelector("[data-browser-notice-leaving]")).not.toBeNull();
    act(() => vi.advanceTimersByTime(200));
    expect(view.querySelector('[data-slot="browser-bottom-cards"]')).toBeNull();
  });

  it("moves keyboard focus to the next card when the focused one closes", () => {
    vi.useFakeTimers();
    showBrowserNotice(TAB, notice("old", { tone: "ok", autoDismissMs: 4_000 }));
    showBrowserNotice(TAB, notice("new"));
    const view = mount(h(BrowserNoticeStack, { host: TAB }));
    const close = () =>
      view.querySelector<HTMLButtonElement>('[data-browser-notice="new"] button[aria-label="Dismiss"]')!;
    act(() => close().focus());
    act(() => close().click());
    expect(cards(view)).toEqual(["old"]);
    expect(
      view.querySelector('[data-browser-notice="old"]')!.contains(document.activeElement),
    ).toBe(true);
    // Still in use, so its feedback waits.
    act(() => vi.advanceTimersByTime(10_000));
    expect(cards(view)).toEqual(["old"]);
    // Once nothing is left to focus, the stack is no longer in use.
    act(() => (document.activeElement as HTMLElement).click());
    expect(cards(view)).toEqual([]);
  });
});
