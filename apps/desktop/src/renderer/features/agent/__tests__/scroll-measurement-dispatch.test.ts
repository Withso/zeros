import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement } from "react";

// Count dispatches, including React's eager no-op bailouts. Those updates can
// retain their updater closure until the otherwise quiet parent renders again.
const hooks = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  writes: vi.fn(), scope: undefined as boolean | undefined,
}));
vi.mock("react", async original => ({
  ...(await original<typeof import("react")>()),
  memo: (component: unknown) => component,
  useContext: () => hooks.scope,
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial: unknown) => [initial, (next: unknown) => hooks.writes(next)],
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect); },
  useLayoutEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect); },
}));

import { CheckpointRail } from "../checkpoint-rail";
import { scrollChatByPage, scrollChatToBoundary } from "../chat-scroll-navigation";
import { useStickyBottom } from "../use-sticky-bottom";

const cleanups: Array<() => void> = [];
const resizes = new Set<() => void>();
beforeEach(() => {
  vi.useFakeTimers(); hooks.effects.length = 0; hooks.writes.mockClear();
  hooks.scope = true;
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout, matchMedia: () => ({ matches: true }) }));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) { resizes.add(callback); }
    observe() {}
    disconnect() { resizes.delete(this.callback); }
  });
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  expect(resizes.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers(); vi.unstubAllGlobals();
});

function scroller(top = 0) {
  let offset = top;
  const el = Object.assign(new EventTarget(), {
    scrollHeight: 2400, clientHeight: 600, firstElementChild: null,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [0, 1000, 2000].map((position, index) => ({
      dataset: { checkpointId: `prompt-${index}` },
      getBoundingClientRect: () => ({ top: position - offset }),
    })),
    querySelector: (selector: string) => {
      const index = Number(/prompt-(\d+)/.exec(selector)?.[1]);
      return Number.isFinite(index) ? { getBoundingClientRect: () => ({ top: index * 1000 - offset }) } : null;
    },
    scrollTo(options: ScrollToOptions) { el.scrollTop = options.top ?? offset; },
    scrollTop: top,
  });
  Object.defineProperty(el, "scrollTop", {
    get: () => offset,
    set: (value: number) => { offset = Math.max(0, Math.min(value, el.scrollHeight - el.clientHeight)); },
  });
  return el;
}
function commit() {
  for (const effect of hooks.effects.splice(0)) {
    const cleanup = effect(); if (cleanup) cleanups.push(cleanup);
  }
  hooks.writes.mockClear();
}
function grow(el: ReturnType<typeof scroller>, rounds = 100) {
  for (let i = 0; i < rounds; i++) {
    el.scrollHeight += 20;
    for (const resize of resizes) resize();
    vi.advanceTimersByTime(16);
  }
}
function findJump(node: unknown, label: string): (() => void) | undefined {
  if (Array.isArray(node)) return node.map(child => findJump(child, label)).find(Boolean);
  if (!isValidElement<{ "aria-label"?: string; onClick?: () => void; children?: unknown }>(node)) return;
  if (node.props["aria-label"] === label) return node.props.onClick;
  return findJump(node.props.children, label);
}

describe("scroll measurements with an idle React parent", () => {
  it.each([
    ["Personal Local", true], ["organization-local", true], ["cloud", undefined],
  ] as const)("%s panel boundaries cancel latest motion and control following without user checkpoints", (_placement, scope) => {
    hooks.scope = scope;
    window.matchMedia = () => ({ matches: false }) as MediaQueryList;
    const el = scroller(900);
    const { jumpToBottom } = useStickyBottom(el as unknown as HTMLElement, []);
    commit();
    jumpToBottom();
    scrollChatToBoundary(el as unknown as HTMLElement, "top");
    el.dispatchEvent(new Event("scrollend"));
    el.dispatchEvent(new Event("scroll"));
    grow(el, 3);
    expect(el.scrollTop).toBe(0);

    scrollChatToBoundary(el as unknown as HTMLElement, "bottom");
    expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
    // No scroll event is guaranteed when the reader requests bottom twice.
    scrollChatToBoundary(el as unknown as HTMLElement, "bottom");
    grow(el, 3);
    expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
  });

  it.each([true, undefined])("keyboard navigation follows user checkpoints and their pinned selection (local=%s)", local => {
    hooks.scope = local;
    const el = scroller(1800);
    const navigateRef = { current: null as ((direction: "previous" | "next" | "first" | "last") => boolean) | null };
    const props = {
      scrollEl: el as unknown as HTMLElement,
      checkpoints: [0, 1, 2].map(index => ({ id: `prompt-${index}`, text: `Prompt ${index}` })),
      bottomSpacerPx: 0,
      onBottomSpacerChange: (height: number) => { el.scrollHeight = 2400 + height; },
      navigateRef,
    };
    CheckpointRail(props); commit();
    expect(navigateRef.current).toBeTypeOf("function");
    // At the tail the last user prompt owns the rail, so Previous must
    // skip the assistant answer and reach the preceding prompt.
    expect(navigateRef.current!("previous")).toBe(true);
    expect(el.scrollTop).toBe(988);
    // Repeated keys before another React render follow the explicit pin.
    navigateRef.current!("previous");
    expect(el.scrollTop).toBe(0);
    navigateRef.current!("next");
    expect(el.scrollTop).toBe(988);
    navigateRef.current!("last");
    expect(el.scrollTop).toBe(1988);
    navigateRef.current!("first");
    expect(el.scrollTop).toBe(0);
  });

  it.each([true, undefined])("Previous leads to the prompt of the answer being read, and Next stays below the last one (local=%s)", local => {
    hooks.scope = local;
    const el = scroller();
    el.scrollHeight = 5000;
    const navigateRef = { current: null as ((direction: "previous" | "next" | "first" | "last") => boolean) | null };
    CheckpointRail({
      scrollEl: el as unknown as HTMLElement,
      checkpoints: [0, 1, 2].map(index => ({ id: `prompt-${index}`, text: `Prompt ${index}` })),
      bottomSpacerPx: 0, onBottomSpacerChange: vi.fn(), navigateRef,
    });
    commit();
    // The end of a long last answer.
    el.scrollTop = 4400;
    expect(navigateRef.current!("next")).toBe(true);
    expect(el.scrollTop).toBe(4400);
    navigateRef.current!("previous");
    expect(el.scrollTop).toBe(1988);
    navigateRef.current!("previous");
    expect(el.scrollTop).toBe(988);
    // Paging away releases the prompt the jump had selected.
    scrollChatByPage(el as unknown as HTMLElement, 1); scrollChatByPage(el as unknown as HTMLElement, 1);
    expect(el.scrollTop).toBe(988 + 2 * 525);
    navigateRef.current!("previous");
    expect(el.scrollTop).toBe(1988);
  });

  it.each([true, undefined])("a page key leaves a growing answer and sticks again at its end (local=%s)", local => {
    hooks.scope = local;
    const el = scroller(1800), page = (direction: -1 | 1) => scrollChatByPage(el as unknown as HTMLElement, direction);
    useStickyBottom(el as unknown as HTMLElement, []); commit();
    page(-1);
    expect(el.scrollTop).toBe(1275);
    grow(el, 3);
    expect(el.scrollTop).toBe(1275);
    page(1); page(1);
    grow(el, 3);
    expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
    // Nothing to scroll: a page key must not stop a short chat from following.
    page(1);
    grow(el, 3);
    expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
  });

  it("a page key in a chat that fits its pane still follows the next answer", () => {
    const el = scroller();
    el.scrollHeight = 600;
    useStickyBottom(el as unknown as HTMLElement, []); commit();
    scrollChatByPage(el as unknown as HTMLElement, -1);
    grow(el, 3);
    expect(el.scrollTop).toBe(60);
  });

  it.each(["Personal Local", "organization-local"])("%s follows 100 growth rounds without retaining no-op updaters", () => {
    const el = scroller(1800);
    useStickyBottom(el as unknown as HTMLElement, []); commit();
    grow(el);
    console.info(JSON.stringify({ measurement: "sticky-bottom", rounds: 100, dispatches: hooks.writes.mock.calls.length }));
    expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
    expect(hooks.writes).not.toHaveBeenCalled();
  });

  it("publishes every real reading/latest transition before React rerenders", () => {
    const el = scroller(1800);
    const { jumpToBottom } = useStickyBottom(el as unknown as HTMLElement, []); commit();
    el.scrollTop = 0; el.dispatchEvent(new Event("scroll"));
    grow(el);
    expect(el.scrollTop).toBe(0);
    jumpToBottom(false);
    el.scrollTop = 0; el.dispatchEvent(new Event("scroll"));
    expect(hooks.writes.mock.calls.map(([value]) => typeof value === "function" ? value(true) : value)).toEqual([false, true, false]);
  });

  it("does not mistake a reader gesture at the bottom for changed UI state", () => {
    const el = scroller(1800);
    useStickyBottom(el as unknown as HTMLElement, []); commit();
    el.dispatchEvent(new Event("wheel")); vi.advanceTimersByTime(16);
    grow(el);
    expect(hooks.writes).not.toHaveBeenCalled();
    expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
  });

  describe("a button down on the text", () => {
    const usePressed = (local: true | undefined, top = 1800) => {
      hooks.scope = local;
      const el = scroller(top);
      useStickyBottom(el as unknown as HTMLElement, []); commit();
      const bottom = () => el.scrollHeight - el.clientHeight;
      // The words pressed, not the chat's own box. Events do not bubble here.
      const press = (target: unknown = {}) => el.dispatchEvent(Object.defineProperty(new Event("pointerdown"), "target", { value: target }));
      const release = (type = "pointerup") => { window.dispatchEvent(new Event(type)); };
      const click = () => { el.dispatchEvent(new Event("click")); };
      return { el, bottom, press, release, click };
    };

    it.each([
      ["the button goes up", "pointerup"], ["the press is cancelled", "pointercancel"], ["the window loses focus", "blur"],
    ].flatMap(([name, type]) => [[name, "Local", type, true], [name, "Cloud", type, undefined]] as const))(
      "keeps the chat still while the answer grows, and catches up when %s (%s)", (_name, _place, type, local) => {
        const { el, bottom, press, release } = usePressed(local);
        press();
        grow(el, 80);
        expect(el.scrollTop).toBe(1800);
        release(type);
        expect(el.scrollTop).toBe(bottom());
        grow(el, 3);
        expect(el.scrollTop).toBe(bottom());
      });

    it("stands still until the last finger is up, and follows on then", () => {
      const { el, bottom } = usePressed(true);
      const touch = (target: EventTarget, type: string, pointerId: number) =>
        target.dispatchEvent(Object.defineProperties(new Event(type), { target: { value: {} }, pointerId: { value: pointerId } }));
      touch(el, "pointerdown", 7);
      touch(el, "pointerdown", 8);
      grow(el, 40);
      touch(window, "pointerup", 7);
      expect(el.scrollTop).toBe(1800);
      touch(window, "pointerup", 8);
      expect(el.scrollTop).toBe(bottom());
      grow(el, 3);
      expect(el.scrollTop).toBe(bottom());
    });

    it("keeps following after a click", () => {
      const { el, bottom, press, release, click } = usePressed(true);
      press();
      grow(el, 5);
      release(); click();
      vi.advanceTimersByTime(16);
      grow(el, 5);
      expect(el.scrollTop).toBe(bottom());
    });

    it("does not scroll for what the click itself opened", () => {
      const { el, press, release, click } = usePressed(true);
      press(); release(); click();
      el.scrollHeight += 400;
      for (const resize of resizes) resize();
      vi.advanceTimersByTime(16);
      grow(el, 3);
      expect(el.scrollTop).toBe(1800);
    });

    it("stays where the reader went when the drag scrolled up", () => {
      const { el, press, release } = usePressed(true);
      press();
      grow(el, 2);
      el.scrollTop = 900; el.dispatchEvent(new Event("scroll"));
      release();
      grow(el, 3);
      expect(el.scrollTop).toBe(900);
    });

    it("does not bring back a reader who was not at the end, nor a jump they stopped", () => {
      const away = usePressed(true, 500);
      away.el.dispatchEvent(new Event("scroll"));
      away.press(); grow(away.el, 3); away.release(); grow(away.el, 3);
      expect(away.el.scrollTop).toBe(500);

      window.matchMedia = () => ({ matches: false }) as MediaQueryList;
      const el = scroller(900);
      const { jumpToBottom } = useStickyBottom(el as unknown as HTMLElement, []); commit();
      el.scrollTo = (options: ScrollToOptions) => { if (options.behavior !== "smooth") el.scrollTop = options.top!; };
      jumpToBottom();
      el.dispatchEvent(Object.defineProperty(new Event("pointerdown"), "target", { value: {} }));
      window.dispatchEvent(new Event("pointerup"));
      vi.advanceTimersByTime(16);
      grow(el, 3);
      expect(el.scrollTop).toBe(900);
    });

    it("follows on after a press on the scroll bar, whose release is never told", () => {
      const { el, bottom, press } = usePressed(true);
      press(el);
      vi.advanceTimersByTime(16);
      grow(el, 3);
      expect(el.scrollTop).toBe(bottom());
    });

    it("notices a release it was not told of, and leaves nothing behind", () => {
      const { el, bottom, press } = usePressed(true);
      press();
      grow(el, 3);
      window.dispatchEvent(Object.assign(new Event("pointermove"), { buttons: 1 }));
      expect(el.scrollTop).toBe(1800);
      window.dispatchEvent(Object.assign(new Event("pointermove"), { buttons: 0 }));
      expect(el.scrollTop).toBe(bottom());
      press();
      const listeners = vi.spyOn(el, "scrollTo");
      for (const cleanup of cleanups.splice(0)) cleanup();
      el.scrollTop = 1000;
      window.dispatchEvent(new Event("pointerup"));
      expect(el.scrollTop).toBe(1000);
      expect(listeners).not.toHaveBeenCalled();
    });
  });

  it.each(["Personal Local", "organization-local"])("%s checkpoint measurements dispatch only a changed region", () => {
    const el = scroller();
    const recomputeRef = { current: null as (() => void) | null };
    CheckpointRail({ scrollEl: el as unknown as HTMLElement,
      checkpoints: [0, 1, 2].map(index => ({ id: `prompt-${index}`, text: `Prompt ${index}` })),
      bottomSpacerPx: 0, onBottomSpacerChange: vi.fn(), recomputeRef });
    commit(); grow(el);
    console.info(JSON.stringify({ measurement: "checkpoint", rounds: 100, dispatches: hooks.writes.mock.calls.length }));
    expect(hooks.writes).not.toHaveBeenCalled();
    el.scrollTop = 1000; recomputeRef.current!();
    grow(el); el.scrollTop = 0; recomputeRef.current!(); grow(el);
    expect(hooks.writes.mock.calls.map(([value]) => typeof value === "function" ? value(0) : value)).toEqual([1, 0]);
  });

  it("preserves default/cloud measurement dispatches", () => {
    hooks.scope = undefined;
    const el = scroller(1800);
    useStickyBottom(el as unknown as HTMLElement, []); commit(); grow(el);
    expect(hooks.writes).toHaveBeenCalledTimes(100);
  });

  it("remembers a clicked checkpoint while measurements run before another render", () => {
    const el = scroller();
    const tree = CheckpointRail({ scrollEl: el as unknown as HTMLElement,
      checkpoints: [0, 1, 2].map(index => ({ id: `prompt-${index}`, text: `Prompt ${index}` })),
      bottomSpacerPx: 0, onBottomSpacerChange: vi.fn() });
    commit(); findJump(tree, "Jump to: Prompt 1")!(); grow(el);
    expect(hooks.writes).toHaveBeenCalledTimes(1);
    expect(hooks.writes).toHaveBeenLastCalledWith(1);
    el.dispatchEvent(new Event("wheel")); el.scrollTop = 0; grow(el);
    expect(hooks.writes.mock.calls.map(([value]) => typeof value === "function" ? value(0) : value)).toEqual([1, 0]);
  });

  it("preserves default/cloud checkpoint dispatches", () => {
    hooks.scope = undefined;
    const el = scroller();
    CheckpointRail({ scrollEl: el as unknown as HTMLElement,
      checkpoints: [0, 1].map(index => ({ id: `prompt-${index}`, text: `Prompt ${index}` })),
      bottomSpacerPx: 0, onBottomSpacerChange: vi.fn() });
    commit(); grow(el);
    expect(hooks.writes).toHaveBeenCalledTimes(100);
  });
});
