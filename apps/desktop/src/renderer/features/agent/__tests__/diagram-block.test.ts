// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Diagram, DiagramLook } from "../../../shared/visualize/diagrams";
import { BLOCK_RESIZED_EVENT } from "../renderers/use-text-reveal";

const drawing = vi.hoisted(() => ({
  known: new Map<string, unknown>(), pictures: new Map<string, string | null>(), wanted: [] as string[], released: [] as string[], ahead: [] as [string, string, number][],
  listeners: new Set<() => void>(),
}));
vi.mock("../../../shared/visualize/diagrams", async (original) => ({
  isDrawable: (await original<typeof import("../../../shared/visualize/diagrams")>()).isDrawable,
  subscribeDiagrams: (listener: () => void) => { drawing.listeners.add(listener); return () => drawing.listeners.delete(listener); },
  knownDiagram: (code: string) => drawing.known.get(code),
  diagramPicture: (code: string, look: DiagramLook) => drawing.pictures.get(look.key + " " + code),
  prepareDiagram: (code: string, look: DiagramLook, distance: number) => {
    drawing.ahead.push([look.key, code, distance]);
    return () => {};
  },
  wantDiagram: (code: string, look: DiagramLook, distance = 0) => {
    const wish = look.key + " " + code + (distance === Infinity ? " (spare)" : "");
    drawing.wanted.push(wish);
    return () => drawing.released.push(wish);
  },
}));
const theme = vi.hoisted(() => ({ variant: "dark" }));
vi.mock("../../../shared/theme/use-theme-variant", () => ({ useThemeVariant: () => theme.variant, useAppThemeRevision: () => 0 }));

const { MarkdownCodeBlock } = await import("../renderers/markdown-code-block");
const { watchReader } = await import("../renderers/reader-place");
const { beginChatScrollNavigation } = await import("../chat-scroll-navigation");

const CODE = "flowchart TD\n  A[Login page] --> B[Callback]";
const DIAGRAM: Diagram = { width: 300, height: 200, name: "Sign-in" };
let host: HTMLElement;
let root: Root;
let views: { target: Element; callback: IntersectionObserverCallback; options: IntersectionObserverInit }[];

const render = (props: { code?: string; lang?: string; writing?: boolean } = {}) =>
  act(async () => root.render(createElement(MarkdownCodeBlock, { code: CODE + "\n", lang: "mermaid", ...props })));
/** The queue has drawn it, dark and light. */
const drawn = (code = CODE, diagram: Diagram | null = DIAGRAM) => act(async () => {
  drawing.known.set(code, diagram);
  if (diagram) for (const look of ["dark", "light"]) drawing.pictures.set(look + " " + code, "data:" + look + ":" + code.length);
  drawing.listeners.forEach((listener) => listener());
});
/** Puts the block this many px below the view. */
const at = (distance: number) => act(async () => views.forEach(({ target, callback, options }) => {
  const top = window.innerHeight + distance;
  callback([{ target, isIntersecting: distance < parseInt(options.rootMargin!), boundingClientRect: { top, bottom: top + 100 } } as IntersectionObserverEntry], {} as IntersectionObserver);
}));
const near = (is = true) => at(is ? 0 : 50_000);
const picture = () => host.querySelector("img");
const button = (name: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === name);
/** The picture covers the code, which shows once this is false. */
const covered = () => !host.querySelector("[data-diagram-picture]")!.classList.contains("invisible");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  views = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback, private options: IntersectionObserverInit) {}
    observe(target: Element) { views.push({ target, callback: this.callback, options: this.options }); }
    disconnect() { views = views.filter(({ callback }) => callback !== this.callback); }
  });
  theme.variant = "dark";
  drawing.known.clear();
  drawing.pictures.clear();
  drawing.listeners.clear();
  drawing.wanted = [];
  drawing.released = [];
  drawing.ahead = [];
  host = document.body.appendChild(document.createElement("div"));
  host.style.overflowY = "auto";
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.documentElement.removeAttribute("style");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("draws a finished diagram once it is near the view, and shows its code until then", async () => {
  await render();
  expect(drawing.wanted).toEqual([]);
  expect(host.querySelector("pre, code")!.textContent).toContain("Login page");
  expect(button("Source")).toBeUndefined();

  await near();
  expect(drawing.wanted).toEqual(["dark " + CODE, "light " + CODE + " (spare)"]);
  expect(picture()).toBeNull();

  await drawn();
  expect(picture()!.getAttribute("src")).toBe("data:dark:" + CODE.length);
  expect(picture()!.alt).toBe("Sign-in");
  expect(button("Source")).toBeDefined();
  expect(button("Expand")).toBeDefined();
});

it("is drawn long before it is near the view, in the look on screen", async () => {
  await render();
  await at(9_000);
  expect(drawing.ahead).toEqual([["dark", CODE, 9_000]]);
  expect(drawing.wanted).toEqual([]);
  await drawn();
  expect(host.querySelector("[style*=aspect-ratio]")).not.toBeNull();
});

it("is found by its turn while the browser does not lay out what is inside", async () => {
  host.dataset.turnKey = "turn-1";
  await render();
  expect(views.map(({ target }) => target)).toEqual([host.querySelector("[data-diagram]"), host]);
});

it("keeps the code in the page under the picture, for find, copy and screen readers", async () => {
  await render();
  const code = host.querySelector("pre") ?? host.querySelector("code")!;
  await near();
  await drawn();
  expect(code.isConnected).toBe(true);
  expect(code.closest(".zeros-md-codeblock")!.classList.contains("language-mermaid")).toBe(true);
  expect(code.closest("[aria-hidden], [hidden], [inert]")).toBeNull();
  expect(button("Source")!.closest("[data-find-skip]")).not.toBeNull();
  expect(host.querySelector("[aria-label='Copy code']")).not.toBeNull();
});

it.each(["mermaid", "Mermaid", "mermaid title=\"Sign-in\""])("draws a block marked %s", async (lang) => {
  await render({ lang });
  await near();
  expect(drawing.wanted).toHaveLength(2);
});

it.each(["", "ts", "mermaid-js", "text"])("leaves a block marked %j as it is", async (lang) => {
  await render({ lang });
  await near();
  expect(host.querySelector("[data-diagram]")).toBeNull();
  expect(drawing.wanted).toEqual([]);
});

it("waits for the end of a diagram the agent is still writing", async () => {
  await render({ writing: true });
  await near();
  expect(drawing.wanted).toEqual([]);
  await render({ writing: false });
  await near();
  expect(drawing.wanted[0]).toBe("dark " + CODE);
});

it.each(["", "  \n \n", "x".repeat(50_001)])("shows a blank or very long block as code (%#)", async (code) => {
  await render({ code });
  await near();
  expect(drawing.wanted).toEqual([]);
  expect(button("Source")).toBeUndefined();
});

it("shows only the code of a diagram that cannot be drawn", async () => {
  await render();
  const before = host.innerHTML;
  await near();
  await drawn(CODE, null);
  expect(host.innerHTML).toBe(before);
});

it("shows the code in the same box while Source is pressed", async () => {
  await render();
  await near();
  await drawn();
  const box = picture()!.parentElement!.getAttribute("style");
  expect(covered()).toBe(true);
  await act(async () => button("Source")!.click());
  expect(button("Source")!.getAttribute("aria-pressed")).toBe("true");
  expect(covered()).toBe(false);
  expect(picture()!.parentElement!.getAttribute("style")).toBe(box);
  await act(async () => button("Source")!.click());
  expect(button("Source")!.getAttribute("aria-pressed")).toBe("false");
  expect(covered()).toBe(true);
});

it("follows the theme with the picture it has ready", async () => {
  await render();
  await near();
  await drawn();
  theme.variant = "light";
  await render({ lang: "mermaid " });
  expect(picture()!.getAttribute("src")).toBe("data:light:" + CODE.length);
  expect(drawing.released).toEqual(["dark " + CODE, "light " + CODE + " (spare)"]);
  expect(drawing.wanted.slice(2)).toEqual(["light " + CODE, "dark " + CODE + " (spare)"]);
});

it("draws in the reader's own colours, and keeps the last picture until it is there", async () => {
  await render();
  await near();
  await drawn();
  document.documentElement.style.setProperty("--fg1", "teal");
  theme.variant = "light";
  await render({ lang: "mermaid " });
  const own = drawing.wanted.at(-1)!;
  expect(drawing.wanted).toHaveLength(3);
  expect(own).toContain("teal");
  expect(picture()!.getAttribute("src")).toBe("data:dark:" + CODE.length);
});

it("lets go of a diagram that is far from the view, and keeps its room", async () => {
  await render();
  await near();
  await drawn();
  await near(false);
  expect(drawing.released).toHaveLength(2);
  const box = picture()!.parentElement!.getAttribute("style");
  await act(async () => {
    drawing.pictures.clear();
    drawing.listeners.forEach((listener) => listener());
  });
  expect(picture()).toBeNull();
  expect(host.querySelector("[style*=aspect-ratio]")!.getAttribute("style")).toBe(box);
  expect(covered()).toBe(false);
});

it("has its final height from the first frame when it was drawn before", async () => {
  drawing.known.set(CODE, DIAGRAM);
  drawing.pictures.set("dark " + CODE, "data:dark");
  await render();
  expect(picture()).not.toBeNull();
  expect(button("Expand")).toBeDefined();
});

it("draws a file's changed diagram and shows the last picture meanwhile", async () => {
  await render();
  await near();
  await drawn();
  const next = CODE + "\n  B --> C";
  await render({ code: next });
  expect(drawing.wanted).toContain("dark " + next);
  expect(picture()!.getAttribute("src")).toBe("data:dark:" + CODE.length);
  await drawn(next);
  expect(picture()!.getAttribute("src")).toBe("data:dark:" + next.length);
});

it("does not change under a press or a selection in it", async () => {
  vi.useFakeTimers();
  await render();
  await near();
  const pressed = vi.spyOn(document.documentElement, "matches").mockImplementation((selector) => selector === ":active");
  await drawn();
  expect(picture()).toBeNull();
  pressed.mockRestore();
  const text = document.createTreeWalker(host.querySelector("pre")!, NodeFilter.SHOW_TEXT).nextNode()!;
  document.getSelection()!.setBaseAndExtent(text, 0, text, 4);
  await act(async () => vi.advanceTimersByTime(1_000));
  expect(picture()).toBeNull();
  document.getSelection()!.removeAllRanges();
  await act(async () => vi.advanceTimersByTime(1_000));
  expect(picture()).not.toBeNull();
});

it("waits until a live reply shows all of it, then has the reply measured again", async () => {
  vi.useFakeTimers();
  const resized = vi.fn();
  host.addEventListener(BLOCK_RESIZED_EVENT, resized);
  host.dataset.revealing = "";
  await render();
  await near();
  const box = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
  const block = host.querySelector("[data-diagram]")!;
  vi.spyOn(block, "getBoundingClientRect").mockReturnValue(box(100, 300));
  const shown = vi.spyOn(host, "getBoundingClientRect").mockReturnValue(box(0, 200));
  await drawn();
  expect(picture()).toBeNull();
  shown.mockReturnValue(box(0, 300));
  resized.mockClear();
  await act(async () => vi.advanceTimersByTime(1_000));
  expect(picture()).not.toBeNull();
  expect(resized).toHaveBeenCalledTimes(1);
});

it("shows the code while it cannot be drawn in the look on screen, and the drawing again in the other one", async () => {
  await render();
  await near();
  await drawn();
  drawing.pictures.set("light " + CODE, null);
  theme.variant = "light";
  await render({ lang: "mermaid " });
  expect(picture()).toBeNull();
  expect(button("Expand")).toBeUndefined();
  theme.variant = "dark";
  await render();
  expect(picture()!.getAttribute("src")).toBe("data:dark:" + CODE.length);
});

it("may be 520 px high", async () => {
  await render();
  await near();
  await drawn(CODE, { width: 300, height: 1040, name: "Ten steps" });
  expect(picture()!.parentElement!.style.width).toBe("150px");
});

/** A chat or a file, 600 px high, scrolled to `from` of 5,000 px, with the
 * block's code at `top` in its view, 100 px high. Its drawing needs 273 px. */
function inScroller(top: number, from = 2_000) {
  Object.defineProperties(host, { scrollTop: { value: from, configurable: true }, clientHeight: { value: 600, configurable: true }, scrollHeight: { value: 5_000, configurable: true } });
  const place = { top };
  vi.spyOn(host, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 600, height: 600 } as DOMRect);
  const block = host.querySelector<HTMLElement>("[data-diagram]")!;
  Object.defineProperty(block, "clientWidth", { value: 600, configurable: true });
  vi.spyOn(block, "getBoundingClientRect").mockImplementation(() => ({ top: place.top, bottom: place.top + 100, height: 100 }) as DOMRect);
  return place;
}
const later = (ms = 300) => act(async () => { vi.advanceTimersByTime(ms); });

it.each([["a chat", "false"], ["a file", undefined]])("leaves %s still when its drawing comes after somebody scrolled there", async (_where, follows) => {
  vi.useFakeTimers();
  if (follows) host.dataset.followsTail = follows;
  await render();
  const place = inScroller(200);
  await near();
  host.dispatchEvent(new Event("wheel"));
  await drawn();
  await later(5_000);
  expect(picture()).toBeNull();
  // Its end goes out of view: only what nobody sees moves.
  place.top = 510;
  await later();
  expect(picture()).not.toBeNull();
});

it.each([
  ["above the view", -120, 2_000, true], ["below the view", 620, 2_000, true], ["over its upper edge", -40, 2_000, true],
  ["over its lower edge", 550, 2_000, true], ["over its lower edge, where the page ends", 550, 4_400, true],
  ["in the middle", 1, 2_000, false], ["at the end, all in view", 499, 2_000, false],
])("%s, a late drawing takes its place or waits", async (_where, top, from, changes) => {
  vi.useFakeTimers();
  host.dataset.followsTail = "false";
  await render();
  inScroller(top, from);
  await near();
  host.dispatchEvent(new Event("wheel"));
  await drawn();
  expect(!!picture()).toBe(changes);
});

it("checks the reading position again if a wheel step overtakes a late drawing", async () => {
  vi.useFakeTimers();
  host.dataset.followsTail = "false";
  await render();
  const place = inScroller(200);
  await near();
  host.dispatchEvent(new Event("wheel"));
  await drawn();
  expect(picture()).toBeNull();

  await act(async () => {
    place.top = -40;
    vi.advanceTimersByTime(200);
    // The block is back in view before the queued update commits.
    place.top = 200;
  });
  expect(picture()).toBeNull();
  place.top = -40;
  await later();
  expect(picture()).not.toBeNull();
});

it("does not get shorter where the page would run out and move", async () => {
  vi.useFakeTimers();
  host.dataset.followsTail = "false";
  await render();
  inScroller(550, 4_390);
  await near();
  host.dispatchEvent(new Event("wheel"));
  await drawn(CODE, { width: 300, height: 10, name: "Small" });
  expect(picture()).toBeNull();
});

it("takes its place while a page opens, and at the end that a chat follows", async () => {
  vi.useFakeTimers();
  for (const follows of [undefined, "false", "true"]) {
    await act(async () => root.unmount());
    host.remove();
    host = document.body.appendChild(document.createElement("div"));
    host.style.overflowY = "auto";
    root = createRoot(host);
    if (follows) host.dataset.followsTail = follows;
    drawing.known.clear();
    await render();
    inScroller(200);
    await near();
    if (follows === "true") host.dispatchEvent(new Event("wheel"));
    await later(3_000);
    await drawn();
    expect(picture(), String(follows)).not.toBeNull();
  }
});

it("waits in a part of a chat that came into the page later, also without a wheel", async () => {
  vi.useFakeTimers();
  host.dataset.followsTail = "false";
  watchReader(host);
  await later(4_000);
  await render();
  inScroller(200);
  await near();
  await drawn();
  await later(2_000);
  expect(picture()).toBeNull();
});

it.each([
  ["to something above it", "above", {}, true], ["to a turn it is in", "around", {}, true],
  ["to something below it, which would move", "below", {}, false],
  ["to something above it that is gone", "gone", {}, false],
  ["and a scroll", "above", { scrolls: true }, false], ["and time to read", "above", { reads: true }, false],
  ["and a move to nothing in particular", "above", { moves: true }, false],
])("after a jump %s, a late drawing takes its place at once or waits", async (_what, where, { scrolls, reads, moves }: { scrolls?: boolean; reads?: boolean; moves?: boolean }, changes) => {
  vi.useFakeTimers();
  host.dataset.followsTail = "false";
  const turn = document.body.appendChild(document.createElement("div"));
  turn.append(host);
  watchReader(host);
  await later(4_000);
  await render();
  inScroller(200);
  await near();
  const text = document.createElement("p");
  if (where === "above") host.prepend(text);
  if (where === "below") host.append(text);
  host.dispatchEvent(new Event("wheel"));
  beginChatScrollNavigation(host, { to: where === "around" ? turn : text });
  // The jump scrolls by itself: that is nobody's reading.
  host.dispatchEvent(new Event("scroll"));
  if (scrolls) host.dispatchEvent(new Event("wheel"));
  if (moves) beginChatScrollNavigation(host);
  if (reads) await later(2_000);
  await drawn();
  await later();
  expect(!!picture()).toBe(changes);
  document.body.append(host);
  turn.remove();
});

it("counts from when the block came into the page, which a jump brings in", async () => {
  vi.useFakeTimers();
  host.dataset.followsTail = "false";
  watchReader(host);
  await later(4_000);
  const text = document.body.appendChild(document.createElement("p"));
  document.body.append(host);
  beginChatScrollNavigation(host, { to: text });
  await later(600);
  await render();
  inScroller(200);
  await near();
  await later(1_200);
  await drawn();
  expect(picture()).not.toBeNull();
  text.remove();
});

it("opens large with zoom and closes with Escape", async () => {
  await render();
  await near();
  await drawn();
  await act(async () => button("Expand")!.click());
  const dialog = document.querySelector<HTMLElement>("[role=dialog]")!;
  const large = dialog.querySelector("img")!;
  const press = (name: string) => act(async () => dialog.querySelector<HTMLElement>(`[aria-label='${name}']`)!.click());
  expect(large.alt).toBe("Sign-in");
  expect(dialog.textContent).toContain("100%");
  await press("Zoom in");
  expect(dialog.textContent).toContain("125%");
  expect(large.style.width).toBe("375px");
  for (let i = 0; i < 20; i++) await press("Zoom out");
  expect(dialog.textContent).toContain("25%");
  expect(dialog.querySelector<HTMLButtonElement>("[aria-label='Zoom out']")!.disabled).toBe(true);
  for (let i = 0; i < 20; i++) await press("Zoom in");
  expect(dialog.textContent).toContain("400%");

  const source = [...dialog.querySelectorAll("button")].find((item) => item.textContent === "Source")!;
  await act(async () => source.click());
  expect(dialog.querySelector("img")).toBeNull();
  expect(dialog.textContent).toContain("Login page");
  expect(dialog.querySelector<HTMLButtonElement>("[aria-label='Zoom out']")!.disabled).toBe(true);
  await act(async () => source.click());

  await act(async () => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(picture()).not.toBeNull();
});
