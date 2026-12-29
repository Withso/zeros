// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { Project } from "../../state/projects-store";
import { SidebarGroupHeader } from "../sidebar-group-header";
import { sidebarGroupOrderAfterMove } from "../sidebar-projection";
import { SidebarReorderList } from "../sidebar-reorder-list";

const move = vi.fn(), toggle = vi.fn(), menu = vi.fn();
const rect = (top: number, height: number, width = 200) => ({ left: 0, top, width, height, right: width, bottom: top + height, x: 0, y: top }) as DOMRect;
const VIEW_TOP = 100, VIEW = 400, HEADER = 28, GAP = 2, ROWS = 90;

const px = (value: string) => Number.parseFloat(value) || 0;
/** From one header to the next in this list. */
const each = (list: HTMLElement) => HEADER + GAP + ("sidebarMoving" in list.dataset ? 0 : ROWS);

/** A 400px list of 28px headers 2px apart. 90px of rows sit under each one, until the list folds. */
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(HTMLElement.prototype, { setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const scroller = this.closest<HTMLElement>("[data-scroller]"), list = scroller?.firstElementChild as HTMLElement | null | undefined;
    if (!scroller || !list || this === scroller) return rect(VIEW_TOP, VIEW);
    const top = VIEW_TOP - scroller.scrollTop, at = [...list.querySelectorAll("[data-header]")].indexOf(this);
    return at < 0 ? rect(top, 0) : rect(top + px(list.style.paddingTop) + at * each(list), HEADER);
  });
  onTestFinished(() => { vi.restoreAllMocks(); });
});

/** Groups in one list; a name that ends in "!" can't move, "other/x" is in another list. */
function show(first: readonly string[]) {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  let mounted = true;
  const unmount = () => { if (mounted) act(() => root.unmount()); mounted = false; };
  onTestFinished(() => { unmount(); host.remove(); });
  function Sidebar({ names, active }: { names: readonly string[]; active: boolean }) {
    const scrollerRef = useRef<HTMLDivElement | null>(null);
    return createElement("div", { ref: scrollerRef, "data-scroller": "", onContextMenu: menu }, createElement(SidebarReorderList, {
      scrollerRef, active,
      onMove: ({ list, key }, place) => {
        move(list, key, place);
        const others = names.filter(name => name !== key), at = others.indexOf(place.key) + (place.side === "after" ? 1 : 0);
        root.render(createElement(Sidebar, { names: [...others.slice(0, at), key, ...others.slice(at)], active }));
      },
      children: names.map(name => createElement(SidebarGroupHeader, {
        key: name, level: "group", label: name, expanded: true, controls: name, onToggle: () => toggle(name), "data-header": name,
        movable: name.endsWith("!") ? undefined : { list: name.split("/").length > 1 ? "other" : "groups", key: name, label: name },
      })),
    }));
  }
  const render = (names: readonly string[], active = true) => act(() => root.render(createElement(Sidebar, { names, active })));
  render(first);
  // Like a real one: at least as tall as its view, and never scrolled past an end.
  const scroller = host.querySelector<HTMLElement>("[data-scroller]")!, box = scroller.firstElementChild as HTMLElement;
  const tall = () => Math.max(VIEW, px(box.style.paddingTop) + box.querySelectorAll("[data-header]").length * each(box) + px(box.style.paddingBottom));
  let scrolled = 0;
  Object.defineProperties(scroller, {
    clientHeight: { get: () => VIEW },
    scrollHeight: { get: tall },
    scrollTop: { get: () => (scrolled = Math.min(scrolled, tall() - VIEW)), set: (top: number) => { scrolled = Math.max(0, Math.min(top, tall() - VIEW)); } },
  });
  const header = (name: string) => host.querySelector<HTMLElement>(`[data-header="${name}"]`)!;
  return {
    render, unmount, header, scroller,
    button: (name: string) => header(name).querySelector("button")!,
    names: () => [...host.querySelectorAll<HTMLElement>("[data-header]")].map(entry => entry.dataset.header),
    lifted: () => document.querySelector<HTMLElement>("[data-sidebar-lifted]"),
    line: () => host.querySelector<HTMLElement>("[data-sidebar-drop-line]")?.style.top,
    said: () => host.querySelector("[data-sidebar-move-announcer]")!.textContent,
    folded: () => host.querySelector("[data-sidebar-moving]") !== null,
  };
}

function pointer(type: string, x: number, y: number, more: { pointerType?: string } & MouseEventInit = {}) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...more });
  Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: more.pointerType ?? "mouse" } });
  return event;
}
const fire = (target: EventTarget, type: string, x = 0, y = 0, more = {}) => act(async () => {
  target.dispatchEvent(pointer(type, x, y, more));
  // Moves are taken once per frame.
  if (type === "pointermove") await new Promise(done => requestAnimationFrame(done));
});
const frames = async (count: number) => { for (let frame = 0; frame < count; frame++) await act(async () => { await new Promise(done => requestAnimationFrame(done)); }); };
/** Lets go as a browser does: the click follows in the same task, on the button that captured the pointer. */
const release = (button: HTMLElement, x: number, y: number) => act(async () => {
  window.dispatchEvent(pointer("pointerup", x, y));
  button.dispatchEvent(pointer("click", x, y, { detail: 1 }));
  await new Promise(done => setTimeout(done, 1));
});
const press = (target: HTMLElement, key: string, more: KeyboardEventInit = { altKey: true }) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more });
  act(() => { target.dispatchEvent(event); });
  return event;
};
/** The middle of the header at `at`, before the list folds. */
const middle = (at: number) => VIEW_TOP + at * (HEADER + GAP + ROWS) + HEADER / 2;
/** From one header to `by` places down (or up) in the folded list. */
const places = (by: number) => by * (HEADER + GAP);

describe("dragging a header in the sidebar", () => {
  it("lifts after a few pixels, folds the list where it stands, shows a line and moves on the drop", async () => {
    const list = show(["a", "b", "c", "d"]), y = middle(2);
    await fire(list.button("c"), "pointerdown", 40, y);
    await fire(window, "pointermove", 42, y + 2);
    expect([list.lifted(), list.folded()]).toEqual([null, false]);
    await fire(window, "pointermove", 40, y - 5);
    expect([list.lifted()!.textContent, list.folded(), list.header("c").dataset.dragging, list.line()]).toEqual(["c", true, "", undefined]);
    // The held header is still where it was pressed.
    expect(list.header("c").getBoundingClientRect().top + HEADER / 2).toBe(y);
    await fire(window, "pointermove", 40, y + places(-2.3));
    // On the gap above the first header.
    expect(list.line()).toBe(`${list.header("a").getBoundingClientRect().top - GAP - VIEW_TOP}px`);
    await release(list.button("c"), 40, y + places(-2.3));
    expect(move.mock.calls).toEqual([["groups", "c", { side: "before", key: "a" }]]);
    expect([list.names(), list.lifted(), list.folded(), list.header("c").dataset.dragging, list.line(), list.said()])
      .toEqual([["c", "a", "b", "d"], null, false, undefined, undefined, "c, 1 of 4"]);
    // The release folds nothing, and the next click is a click again.
    expect(toggle).not.toHaveBeenCalled();
    await fire(list.button("c"), "click", 0, 0, { detail: 1 });
    expect(toggle).toHaveBeenCalledExactlyOnceWith("c");
  });

  it("changes nothing in the two gaps around the header's own place", async () => {
    const list = show(["a", "b", "c", "d"]), y = middle(1);
    for (const by of [-0.4, 0.4]) {
      await fire(list.button("b"), "pointerdown", 40, y);
      await fire(window, "pointermove", 40, y + places(by));
      expect([list.folded(), list.line()]).toEqual([true, undefined]);
      await release(list.button("b"), 40, y + places(by));
    }
    expect([move.mock.calls, toggle.mock.calls]).toEqual([[], []]);
  });

  it("holds the header in place in a scrolled list that folds shorter than its view", async () => {
    // 9 groups scroll by 400px; folded, they fill 270 of the 400px, so the fourth would slide down without room below.
    const list = show(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
    list.scroller.scrollTop = 340;
    const y = middle(3) - 340;
    await fire(list.button("d"), "pointerdown", 40, y);
    await fire(window, "pointermove", 45, y);
    expect([list.header("d").getBoundingClientRect().top + HEADER / 2, list.line()]).toEqual([y, undefined]);
    await release(list.button("d"), 45, y);
    expect([move.mock.calls, list.scroller.scrollTop]).toEqual([[], 340]);
  });

  it("scrolls at an edge that the pointer goes to, until the last place shows", async () => {
    const list = show(Array.from({ length: 18 }, (_, index) => `g${index}`));
    // 10px above the end. A sideways move leaves it there.
    const y = VIEW_TOP + VIEW - 10;
    list.scroller.scrollTop = middle(14) - y;
    await fire(list.button("g14"), "pointerdown", 40, y);
    await fire(window, "pointermove", 60, y);
    const held = list.scroller.scrollTop;
    await frames(4);
    expect(list.scroller.scrollTop).toBe(held);
    await fire(window, "pointermove", 60, y + 60);
    await frames(4);
    expect(list.scroller.scrollTop).toBeGreaterThan(held);
    // Three more headers and the line below them, about 230ms away.
    await frames(40);
    const bottom = list.header("g17").getBoundingClientRect().bottom;
    expect(bottom).toBeLessThanOrEqual(VIEW_TOP + VIEW - GAP);
    expect(bottom).toBeGreaterThan(VIEW_TOP + VIEW - places(1));
    await release(list.button("g14"), 60, y + 60);
    expect(move.mock.calls).toEqual([["groups", "g14", { side: "after", key: "g17" }]]);
    // The moved header is in view, where the unfolded list is far taller.
    expect(list.header("g14").getBoundingClientRect().bottom).toBeLessThanOrEqual(VIEW_TOP + VIEW);
  });

  it("scrolls nothing at an edge while every place of its own list shows", async () => {
    const list = show(["other/a", "other/b", ...Array.from({ length: 30 }, (_, index) => `g${index}`)]);
    await fire(list.button("other/a"), "pointerdown", 40, middle(0));
    await fire(window, "pointermove", 40, VIEW_TOP + VIEW);
    await frames(4);
    expect([list.scroller.scrollTop, list.line()]).toEqual([0, `${list.header("other/b").getBoundingClientRect().bottom - VIEW_TOP}px`]);
    await release(list.button("other/a"), 40, VIEW_TOP + VIEW);
    expect(move.mock.calls).toEqual([["other", "other/a", { side: "after", key: "other/b" }]]);
  });

  it("aims again when a wheel moves the headers under a still pointer", async () => {
    const list = show(Array.from({ length: 30 }, (_, index) => `g${index}`));
    await fire(list.button("g0"), "pointerdown", 40, middle(0));
    await fire(window, "pointermove", 40, middle(0) + places(2.3));
    const line = px(list.line()!);
    list.scroller.scrollTop += places(3);
    await act(async () => { list.scroller.dispatchEvent(new Event("scroll")); });
    expect(px(list.line()!)).toBe(line + places(3));
    await release(list.button("g0"), 40, middle(0) + places(2.3));
    expect(move.mock.calls).toEqual([["groups", "g0", { side: "after", key: "g5" }]]);
  });

  it("never passes a header that can't move, or one of another list", async () => {
    const list = show(["other/a", "a", "b", "c", "archived!"]);
    await fire(list.button("a"), "pointerdown", 40, middle(1));
    await fire(window, "pointermove", 40, middle(1) + places(30));
    expect(list.line()).toBe(`${list.header("c").getBoundingClientRect().bottom - VIEW_TOP}px`);
    await release(list.button("a"), 40, middle(1) + places(30));
    await fire(list.button("c"), "pointerdown", 40, middle(2));
    await fire(window, "pointermove", 40, middle(2) + places(-30));
    await release(list.button("c"), 40, middle(2) + places(-30));
    expect(move.mock.calls).toEqual([["groups", "a", { side: "after", key: "c" }], ["groups", "c", { side: "before", key: "b" }]]);
    expect(list.names()).toEqual(["other/a", "c", "b", "a", "archived!"]);
    // The only one of its list, and one that can't move, stay put.
    for (const [name, at] of [["other/a", 0], ["archived!", 4]] as const) {
      await fire(list.button(name), "pointerdown", 40, middle(at));
      await fire(window, "pointermove", 40, middle(2));
      expect(list.lifted()).toBeNull();
      await release(list.button(name), 40, middle(2));
    }
  });

  it("leaves a click, the other button and a finger alone", async () => {
    const list = show(["a", "b", "c"]), button = list.button("b");
    await fire(button, "pointerdown", 40, middle(1));
    await release(button, 41, middle(1));
    expect(toggle.mock.calls).toEqual([["b"]]);
    for (const more of [{ button: 2 }, { ctrlKey: true }, { pointerType: "touch" }]) {
      await fire(button, "pointerdown", 40, middle(1), more);
      await fire(window, "pointermove", 40, middle(0));
      expect(list.lifted()).toBeNull();
      await fire(window, "pointerup", 40, middle(0));
    }
    await fire(button, "contextmenu");
    expect([menu.mock.calls.length, move.mock.calls]).toEqual([1, []]);
  });

  it.each([
    ["Esc", () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); })],
    ["a cancelled pointer", () => fire(window, "pointercancel")],
    ["another window", () => act(async () => { window.dispatchEvent(new Event("blur")); })],
  ])("%s puts everything back, and letting go afterwards folds nothing", async (_, stop) => {
    const list = show(["a", "b", "c", "d"]);
    list.scroller.scrollTop = 60;
    await fire(list.button("d"), "pointerdown", 40, middle(3) - 60);
    await fire(window, "pointermove", 40, middle(3) - 60 + places(-2.3));
    expect(list.line()).toBeDefined();
    await stop();
    expect([list.lifted(), list.folded(), list.line(), list.header("d").dataset.dragging, list.scroller.scrollTop]).toEqual([null, false, undefined, undefined, 60]);
    await fire(window, "pointermove", 40, middle(0));
    await release(list.button("d"), 40, middle(0));
    expect([move.mock.calls, toggle.mock.calls, list.names()]).toEqual([[], [], ["a", "b", "c", "d"]]);
  });

  it("follows a list that changes under it, and lets go when its header or the sidebar leaves", async () => {
    const list = show(["a", "b", "c", "d"]), y = middle(2);
    await fire(list.button("c"), "pointerdown", 40, y);
    await fire(window, "pointermove", 40, y + places(-0.4));
    // One more above it: its own place, and so what a drop does, stays the same.
    list.render(["new", "a", "b", "c", "d"]);
    expect([list.header("c").getBoundingClientRect().top + HEADER / 2, list.line()]).toEqual([y, undefined]);
    // Fewer below it: the line moves up to the new last place.
    await fire(window, "pointermove", 40, y + places(2));
    list.render(["new", "a", "b", "c", "e", "f"]);
    const line = px(list.line()!);
    list.render(["new", "a", "b", "c", "e"]);
    expect(px(list.line()!)).toBe(line - places(1));
    await release(list.button("c"), 40, y + places(2));
    expect(move.mock.calls).toEqual([["groups", "c", { side: "after", key: "e" }]]);
    move.mockClear();

    list.render(["new", "a", "b", "c"]);
    await fire(list.button("c"), "pointerdown", 40, middle(3));
    await fire(window, "pointermove", 40, middle(3) + places(-2.3));
    list.render(["new", "a", "b"]);
    expect([list.lifted(), list.folded(), list.line()]).toEqual([null, false, undefined]);

    await fire(list.button("a"), "pointerdown", 40, middle(1));
    await fire(window, "pointermove", 40, middle(1) + places(2));
    list.render(["new", "a", "b"], false);
    expect([list.lifted(), list.folded()]).toEqual([null, false]);

    list.render(["new", "a", "b"]);
    await fire(list.button("a"), "pointerdown", 40, middle(1));
    await fire(window, "pointermove", 40, middle(1) + places(2));
    list.unmount();
    expect(list.lifted()).toBeNull();
    await fire(window, "pointerup", 40, middle(0));
    expect(move).not.toHaveBeenCalled();
  });
});

describe("moving a header with the keyboard", () => {
  it("goes one place at a time, keeps the focus and says where it is", () => {
    const list = show(["a", "b", "c", "archived!"]);
    list.button("a").focus();
    expect(press(list.button("a"), "ArrowDown").defaultPrevented).toBe(true);
    expect([list.names(), list.said(), document.activeElement]).toEqual([["b", "a", "c", "archived!"], "a, 2 of 3", list.button("a")]);
    press(list.button("a"), "ArrowDown");
    // The end: nothing passes the last header that moves, and the page doesn't scroll instead.
    expect(press(list.button("a"), "ArrowDown").defaultPrevented).toBe(true);
    expect([list.names(), move.mock.calls.length, list.said()]).toEqual([["b", "c", "a", "archived!"], 2, "a, 3 of 3"]);
    press(list.button("a"), "ArrowUp");
    expect(move).toHaveBeenLastCalledWith("groups", "a", { side: "before", key: "c" });
    expect(list.names()).toEqual(["b", "a", "c", "archived!"]);
  });

  it("leaves other keys and headers that can't move alone", () => {
    const list = show(["a", "b", "archived!"]);
    for (const [name, key, more] of [
      ["a", "ArrowDown", {}], ["a", "ArrowDown", { altKey: true, metaKey: true }], ["a", "ArrowDown", { altKey: true, shiftKey: true }],
      ["a", "ArrowRight", { altKey: true }], ["archived!", "ArrowUp", { altKey: true }],
    ] as const) expect(press(list.button(name), key, more).defaultPrevented).toBe(false);
    expect(move).not.toHaveBeenCalled();
    expect([list.button("a"), list.button("archived!")].map(button => button.getAttribute("aria-keyshortcuts"))).toEqual(["Alt+ArrowUp Alt+ArrowDown", null]);
  });
});

describe("the order that a move saves", () => {
  const project = (id: string, more: Partial<Project> = {}): Project =>
    ({ id, name: id, repoRoot: `/repos/${id}`, repoSlug: id, originUrl: null, isGitRepository: true, addedAt: 1, ...more });
  const web = project("web", { originUrl: "git@github.com:acme/web.git" });
  const cloudWeb = project("cloud-web", {
    id: "cloud-repository:11111111-1111-4111-8111-111111111111:github.com:acme/web", repoRoot: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
    originUrl: "https://github.com/acme/web.git",
  });
  const projects = [web, cloudWeb, project("docs"), project("folder", { isGitRepository: false }), project("api")];
  const after = (groupingId: "repository" | "status", key: string, side: "before" | "after", beside: string, saved?: string[], unifiedPlacements = true) =>
    sidebarGroupOrderAfterMove({ groupingId, projects, unifiedPlacements, view: { groupOrder: saved ? { [groupingId]: saved } : {} } }, key, { side, key: beside });

  it("names every repository, also those that a filter hides, and a joined Local and Cloud one once", () => {
    expect(after("repository", "api", "before", "web")).toEqual(["api", "web", "docs"]);
    expect(after("repository", "web", "after", "docs")).toEqual(["docs", "web", "api"]);
    // Each side is a group of its own where the two aren't joined.
    expect(after("repository", "api", "before", "web", undefined, false)).toEqual(["api", "web", cloudWeb.id, "docs"]);
  });

  it("moves one group within the saved order, and puts new ones where they show", () => {
    expect(after("repository", "docs", "before", "web", ["api", "web"])).toEqual(["api", "docs", "web"]);
    expect(after("status", "idle", "before", "needs-you")).toEqual(["idle", "needs-you", "working", "archived"]);
    expect(after("status", "working", "after", "idle", ["idle", "needs-you", "working", "archived"])).toEqual(["idle", "working", "needs-you", "archived"]);
  });

  it("keeps the order when either group is gone", () => {
    expect(after("repository", "gone", "before", "web")).toEqual(["web", "docs", "api"]);
    expect(after("repository", "api", "before", "gone")).toEqual(["web", "docs", "api"]);
  });
});
