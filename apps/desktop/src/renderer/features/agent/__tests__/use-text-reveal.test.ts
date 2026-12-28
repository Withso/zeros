// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTextReveal } from "../renderers/use-text-reveal";

// jsdom has no layout: give the message a height and lines a place.
const HEIGHT = 120;
let host: HTMLElement;
let root: Root;

function Probe({ html, source, live = true, phase, paused }: { html: string; source: string; live?: boolean; phase?: string; paused?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useTextReveal(ref, { source, live, turnLive: live, active: true, createdAt: Date.now(), phase, paused });
  return createElement("div", { ref, className: "zeros-agent-md", dangerouslySetInnerHTML: { __html: html } });
}

const render = (props: Parameters<typeof Probe>[0]) => act(() => root.render(createElement(Probe, props)));
const prose = () => host.querySelector<HTMLElement>(".zeros-agent-md")!;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(HEIGHT);
  if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = () => new DOMRect();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useTextReveal", () => {
  it("shows an authoritative correction of a held draft at once", () => {
    render({ html: "<p>A one-line draft</p>", source: "A one-line draft" });
    expect(prose().dataset.revealHeld).toBe("");
    render({ html: "<p>A different answer</p>", source: "A different answer" });
    expect(prose().dataset.revealHeld).toBeUndefined();
  });

  it("keeps unreleased units out of reach of assistive technology and the keyboard", () => {
    // Paragraphs at 0-20 and 30-50px; the first is complete, the second still
    // growing, so only the first is released.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const bottom = Number(this.getAttribute("data-bottom") ?? HEIGHT);
      return new DOMRect(0, this.hasAttribute("data-bottom") ? bottom - 20 : 0, 100, this.hasAttribute("data-bottom") ? 20 : HEIGHT);
    });
    render({ html: "<p data-bottom=\"20\">First paragraph.</p><p data-bottom=\"50\">Second, still <a href=\"#\">growing</a></p>",
      source: "First paragraph.\n\nSecond, still [growing](#) and", phase: "final_answer" });
    const [first, second] = prose().querySelectorAll("p");
    expect(prose().style.maxHeight).toBe("20.0px");
    expect(first.inert).toBeFalsy();
    expect(second.inert).toBe(true);
    expect(second.dataset.revealInert).toBe("");
  });

  it("does not hold back lines for a sign inside code", () => {
    vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
      Array.from({ length: 5 }, (_, line) => new DOMRect(0, line * 20, 100, 18)) as unknown as DOMRectList);
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 10, 18));
    const words = "is the shell's own number, over several lines";
    render({ html: `<p>Then <code>$$</code> ${words}</p>`, source: `Then \`\`$$\`\` ${words}`, phase: "final_answer" });
    expect(prose().style.maxHeight).toBe("79.0px");
    act(() => root.unmount());
    root = createRoot(host);
    render({ html: `<p>Then <code data-formula="$$">$$</code></p>`, source: "Then $$", phase: "final_answer" });
    expect(prose().style.maxHeight).toBe("0.0px");
  });

  it("keeps a released unit whole when an image in it loads and grows it", () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const bottom = Number(this.getAttribute("data-bottom") ?? HEIGHT);
      return new DOMRect(0, this.hasAttribute("data-bottom") ? bottom - 20 : 0, 100, this.hasAttribute("data-bottom") ? 20 : HEIGHT);
    });
    render({ html: "<p data-bottom=\"20\"><img src=\"x.png\"> First.</p><p data-bottom=\"50\">Second, still</p>",
      source: "![x](x.png) First.\n\nSecond, still", phase: "final_answer" });
    expect(prose().style.maxHeight).toBe("20.0px");
    const [first, second] = prose().querySelectorAll("p");
    first.setAttribute("data-bottom", "60");
    second.setAttribute("data-bottom", "90");
    act(() => { prose().querySelector("img")!.dispatchEvent(new Event("load")); });
    expect(prose().style.maxHeight).toBe("60.0px");
  });

  it("does not observe or measure a settled message", () => {
    const observe = vi.fn();
    vi.stubGlobal("ResizeObserver", class { observe = observe; disconnect() {} unobserve() {} });
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    render({ html: "<p>Settled answer.</p>", source: "Settled answer.", live: false });
    expect(observe).not.toHaveBeenCalled();
    expect(rect).not.toHaveBeenCalled();
  });

  /** Every element with `data-bottom` is 20px high and ends there. */
  const place = () => vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const bottom = Number(this.getAttribute("data-bottom") ?? HEIGHT);
    return new DOMRect(0, this.hasAttribute("data-bottom") ? bottom - 20 : 0, 100, this.hasAttribute("data-bottom") ? 20 : HEIGHT);
  });

  it("shows nothing more while a press is on it, and goes on after", () => {
    place();
    const one = '<p data-bottom="20">One.</p><p data-bottom="50">Two</p>';
    const two = '<p data-bottom="20">One.</p><p data-bottom="50">Two.</p><p data-bottom="80">Three</p>';
    const time = vi.spyOn(performance, "now").mockReturnValue(1_000);
    render({ html: one, source: "One.\n\nTwo", phase: "final_answer" });
    expect(prose().style.maxHeight).toBe("20.0px");
    time.mockReturnValue(2_000);
    render({ html: two, source: "One.\n\nTwo.\n\nThree", phase: "final_answer", paused: true });
    expect(prose().style.maxHeight).toBe("20.0px");
    render({ html: two, source: "One.\n\nTwo.\n\nThree", phase: "final_answer" });
    expect(prose().style.maxHeight).toBe("50.0px");
  });

  it("puts a list item in reach once its nested list is what counts", () => {
    place();
    vi.spyOn(performance, "now").mockReturnValue(1_000);
    render({ html: '<p data-bottom="20">One.</p><ul><li data-bottom="50">Item</li></ul>', source: "One.\n\n- Item", phase: "final_answer" });
    const item = prose().querySelector("li")!;
    expect(item.inert).toBe(true);
    // The same element grows a nested list, whose items are now the units.
    const nested = document.createElement("ul");
    nested.innerHTML = '<li data-bottom="70">Nested</li>';
    item.append(nested);
    render({ html: '<p data-bottom="20">One.</p><ul><li data-bottom="50">Item</li></ul>', source: "One.\n\n- Item\n  - Nested", phase: "final_answer" });
    expect(prose().querySelector("li")).toBe(item);
    expect(item.inert).toBeFalsy();
    expect(item.dataset.revealInert).toBeUndefined();
    expect(nested.querySelector("li")!.inert).toBe(true);
  });
});
