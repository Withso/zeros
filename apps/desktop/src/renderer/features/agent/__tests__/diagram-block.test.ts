// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Diagram, DiagramLook } from "../../../shared/visualize/diagrams";
import { BLOCK_RESIZED_EVENT } from "../renderers/use-text-reveal";

const drawing = vi.hoisted(() => ({
  known: new Map<string, unknown>(), pictures: new Map<string, string>(), wanted: [] as string[], released: [] as string[],
  listeners: new Set<() => void>(),
}));
vi.mock("../../../shared/visualize/diagrams", async (original) => ({
  isDrawable: (await original<typeof import("../../../shared/visualize/diagrams")>()).isDrawable,
  subscribeDiagrams: (listener: () => void) => { drawing.listeners.add(listener); return () => drawing.listeners.delete(listener); },
  knownDiagram: (code: string) => drawing.known.get(code),
  diagramPicture: (code: string, look: DiagramLook) => drawing.pictures.get(look.key + " " + code),
  wantDiagram: (code: string, look: DiagramLook, spare = false) => {
    const wish = look.key + " " + code + (spare ? " (spare)" : "");
    drawing.wanted.push(wish);
    return () => drawing.released.push(wish);
  },
}));
const theme = vi.hoisted(() => ({ variant: "dark" }));
vi.mock("../../../shared/theme/use-theme-variant", () => ({ useThemeVariant: () => theme.variant, useAppThemeRevision: () => 0 }));

const { MarkdownCodeBlock } = await import("../renderers/markdown-code-block");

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
const near = (isIntersecting = true) => act(async () => views.forEach(({ target, callback }) =>
  callback([{ target, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver)));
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
  host = document.body.appendChild(document.createElement("div"));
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
