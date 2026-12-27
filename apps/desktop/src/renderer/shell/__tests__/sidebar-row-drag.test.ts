// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { sidebarRowPlaces, useSidebarRowDrag } from "../sidebar-row-drag";

const drop = vi.fn(), open = vi.fn();
const rect = (top: number, height: number) => ({ left: 0, top, width: 200, height, right: 200, bottom: top + height, x: 0, y: top }) as DOMRect;
const VIEW = 400, SECTION = 100;

/** Sections of 100px in a 400px view, each with one 40px row in its middle. */
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(HTMLElement.prototype, { setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const scroller = this.closest<HTMLElement>("[data-scroller]"), section = this.closest("[data-sidebar-place], [data-sidebar-section]");
    if (!scroller || !section) return rect(0, VIEW);
    const top = [...scroller.children].indexOf(section) * SECTION - scroller.scrollTop;
    return this === section ? rect(top, SECTION) : rect(top + 30, 40);
  });
  onTestFinished(() => { vi.restoreAllMocks(); });
});

const PLACES: Record<string, string[]> = { a: ["pinned", "week", "waiting"], b: ["mine", "waiting", "week"], c: [] };
/** Where each row stands. */
const AT = { week: "b", waiting: "c", mine: "a" } as Record<string, string>;

function show(sections = ["week", "waiting", "following", "mine"]) {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); });
  function Sidebar({ active, at }: { active: boolean; at: Record<string, string> }) {
    const scrollerRef = useRef<HTMLDivElement | null>(null);
    const onPointerDown = useSidebarRowDrag({ scrollerRef, active, placesOf: id => new Set(PLACES[id]), onDrop: drop });
    return createElement("div", { ref: scrollerRef, "data-scroller": "", onPointerDown },
      ...sections.map(id => createElement("div", { key: id, "data-sidebar-place": id },
        at[id] && createElement("div", { "data-workspace-tab": "true", "data-workspace-id": at[id], onClick: () => open(at[id]) },
          createElement("button", { "data-open": at[id] }), createElement("span", null, createElement("button", { "data-archive": at[id] }))))),
      createElement("div", { "data-sidebar-section": "archived" }));
  }
  const render = (active = true, at = AT) => act(() => root.render(createElement(Sidebar, { active, at })));
  render();
  return {
    render,
    button: (id: string, kind = "open") => host.querySelector<HTMLElement>(`[data-${kind}="${id}"]`)!,
    over: () => host.querySelector<HTMLElement>("[data-sidebar-over]")?.dataset.sidebarPlace ?? null,
    held: () => host.querySelector<HTMLElement>("[data-scroller]")!.dataset.sidebarRowHeld,
    faded: () => host.querySelector("[data-dragging]") !== null,
    lifted: () => document.querySelector<HTMLElement>("[data-sidebar-lifted]"),
    scroller: host.querySelector<HTMLElement>("[data-scroller]")!,
  };
}

const pointer = (type: string, x: number, y: number, more: { pointerType?: string } & MouseEventInit = {}) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...more });
  Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: more.pointerType ?? "mouse" } });
  return event;
};
const fire = (target: EventTarget, type: string, x: number, y: number, more = {}) => act(async () => {
  target.dispatchEvent(pointer(type, x, y, more));
  // Moves are taken once per frame.
  if (type === "pointermove") await new Promise(done => requestAnimationFrame(done));
});
/** Lets go as a browser does: the click follows in the same task, on the button that captured the pointer. */
const release = (button: HTMLElement, x: number, y: number) => act(async () => {
  window.dispatchEvent(pointer("pointerup", x, y));
  button.dispatchEvent(pointer("click", x, y, { detail: 1 }));
  await new Promise(done => setTimeout(done, 1));
});
/** The middle of the section at `at`. */
const middle = (at: number) => at * SECTION + SECTION / 2;

it("lifts a row after a few pixels, tints the section it would go to, and drops it there without opening it", async () => {
  const list = show(), a = list.button("a");
  await fire(a, "pointerdown", 40, middle(3));
  await fire(window, "pointermove", 42, middle(3) - 2);
  expect([list.lifted(), list.faded(), list.over()]).toEqual([null, false, null]);
  // Over its own section nothing would change.
  await fire(window, "pointermove", 40, middle(3) - 10);
  expect([list.faded(), list.over(), list.held()]).toEqual([true, null, ""]);
  await fire(window, "pointermove", 40, middle(1));
  expect([list.over(), list.lifted()!.style.transform]).toEqual(["waiting", "translate(0px, 130px)"]);
  await fire(window, "pointermove", 40, middle(0));
  expect(list.over()).toBe("week");
  await release(a, 40, middle(0));
  expect(drop.mock.calls).toEqual([["a", "week"]]);
  expect(open).not.toHaveBeenCalled();
  expect([list.lifted(), list.faded(), list.over(), list.held()]).toEqual([null, false, null, undefined]);
});

it("says no over a section that can't take the row, and drops nothing there, outside the list or on Archived", async () => {
  const list = show(["week", "following", "mine"]), b = list.button("b");
  await fire(b, "pointerdown", 40, middle(0));
  await fire(window, "pointermove", 40, middle(1));
  expect([list.over(), list.held()]).toEqual([null, "no"]);
  await release(b, 40, middle(1));
  for (const [x, y] of [[300, middle(2)], [40, middle(3)]] as const) {
    await fire(b, "pointerdown", 40, middle(0));
    await fire(window, "pointermove", 40, middle(2));
    expect(list.over()).toBe("mine");
    await fire(window, "pointermove", x, y);
    expect([list.over(), list.held()]).toEqual([null, ""]);
    await release(b, x, y);
  }
  expect(drop).not.toHaveBeenCalled();
});

it("still opens on a click, and starts from no other button, press or row without a place to go", async () => {
  const list = show(), a = list.button("a");
  await fire(a, "pointerdown", 40, middle(3));
  await release(a, 41, middle(3));
  expect(open).toHaveBeenCalledWith("a");
  for (const [target, more] of [
    [list.button("a", "archive"), {}], [list.button("c"), {}], [a, { button: 2 }], [a, { ctrlKey: true }], [a, { pointerType: "touch" }],
  ] as const) {
    await fire(target, "pointerdown", 40, middle(3), more);
    await fire(window, "pointermove", 40, middle(0));
    expect(list.lifted()).toBeNull();
    window.dispatchEvent(pointer("pointerup", 40, middle(0)));
  }
  expect(drop).not.toHaveBeenCalled();
});

it("keeps a row that the list moves, and lets go of it on Esc, when the list leaves the screen and when the row goes away", async () => {
  const list = show();
  const held = async () => {
    await fire(list.button("a"), "pointerdown", 40, middle(3));
    await fire(window, "pointermove", 40, middle(0));
    expect(list.over()).toBe("week");
  };
  const gone = async () => {
    expect([list.lifted(), list.over(), list.held()]).toEqual([null, null, undefined]);
    await act(async () => { window.dispatchEvent(pointer("pointerup", 40, middle(0))); await new Promise(done => setTimeout(done, 1)); });
  };
  await held();
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  await gone();
  // The browser takes the pointer from a row that the list puts elsewhere, and from one that is drawn anew.
  const capture = vi.spyOn(HTMLElement.prototype, "setPointerCapture");
  await held();
  capture.mockClear();
  act(() => { list.button("a").dispatchEvent(pointer("lostpointercapture", 40, middle(0))); });
  expect([list.over(), capture.mock.contexts]).toEqual(["week", [list.button("a")]]);
  capture.mockClear();
  list.render(true, { week: "b", waiting: "a" });
  expect([list.over(), list.faded(), capture.mock.contexts]).toEqual(["week", true, [list.button("a")]]);
  await fire(window, "pointermove", 40, middle(1));
  expect([list.over(), list.held()]).toEqual([null, ""]);
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  await gone();
  expect(list.faded()).toBe(false);
  list.render();
  await held();
  list.render(false);
  await gone();
  list.render();
  await held();
  list.render(true, { week: "b", waiting: "c" });
  await gone();
  expect(drop).not.toHaveBeenCalled();
});

it("offers a row the sections that would take it", () => {
  const own = ["own-a", "own-b"], places = (more: Partial<Parameters<typeof sidebarRowPlaces>[0]>) => [...sidebarRowPlaces({ own, pinned: false, placed: false, back: null, ...more })];
  expect(places({})).toEqual(["own-a", "own-b", "pinned"]);
  // An older server, and one on another computer.
  expect(places({ pinned: null })).toEqual(own);
  expect(places({ own: [], pinned: null })).toEqual([]);
  expect(places({ placed: true, back: "mine" })).toEqual([...own, "pinned", "mine"]);
  expect(places({ pinned: true, placed: true, back: "mine" })).toEqual([...own, "mine"]);
  // A teammate's row, followed or not.
  expect(places({ placed: true, back: "following" })).toEqual([...own, "pinned", "mine", "following"]);
  expect(places({ placed: true, back: null })).toEqual([...own, "pinned", "mine"]);
  // A child goes back under its parent.
  expect(places({ pinned: true, placed: true, back: "own-a" })).toEqual(own);
});
