// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityScope } from "../../shared/ui/loading/activity-scope";
import { ActivityShimmer } from "../../shared/ui/loading/activity-shimmer";
import { GIBBERISH_THINKING_MS, gibberishThinking } from "../../shared/ui/loading/gibberish-thinking";
import { SweepText } from "../../shared/ui/loading/sweep-text";

vi.hoisted(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });

let focused = true;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000); focused = true;
  document.hasFocus = () => focused;
  Element.prototype.getAnimations ??= () => [];
  window.matchMedia ??= (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); });
const front = (on: boolean) => act(() => { focused = on; window.dispatchEvent(new Event(on ? "focus" : "blur")); });
const word = (scope: boolean | undefined) => createElement(ActivityScope.Provider, { value: scope },
  createElement(SweepText, { className: "zeros-working-shimmer" }, "Working"));
const resting = () => document.querySelector(".zeros-working-shimmer")!.hasAttribute("data-resting");

describe("a word with a light sweeping through it", () => {
  it("rests while Zeros isn't in front and moves again when it is", () => {
    act(() => root.render(word(true)));
    expect(resting()).toBe(false);
    front(false); expect(resting()).toBe(true);
    front(true); expect(resting()).toBe(false);
    act(() => root.render(word(false)));
    expect(resting()).toBe(true);
  });

  it("is at rest from its first paint when it appears behind another app", () => {
    focused = false;
    expect(renderToStaticMarkup(word(true))).toContain('data-resting=""');
    focused = true;
    expect(renderToStaticMarkup(word(true))).not.toContain("data-resting");
    // Without an owner that says whether it shows, it keeps moving.
    focused = false;
    expect(renderToStaticMarkup(word(undefined))).not.toContain("data-resting");
  });

  it.each([
    ["zeros-working-shimmer", "apps/desktop/src/renderer/shell/sidebar-workspace-status.css", "fg3"],
    ["zeros-gibberish-thinking", "styles/global/animations.css", "fg2"],
    ["zeros-browser-tab-working", "styles/global/animations.css", "fg2"],
  ])("%s rests in the grey Reduce Motion gives it", (name, file, grey) => {
    const css = readFileSync(file, "utf8");
    const rule = (from: string, selector: string) => from.slice(from.indexOf(selector)).match(/\{([^}]*)\}/)?.[1]?.replace(/\s+|!important/g, "");
    const still = `animation:none;color:var(--${grey});background:none;`;
    const rest = rule(css, `.${name}[data-resting]`)!, sweep = rule(css, `.${name} {`)!;
    expect(rest).toContain(still);
    expect(rule(css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)")), `.${name} {`)).toBe(still);
    // The grey under its light is the resting one, or fades from it on return.
    if (sweep.includes("--sweep-grey")) {
      expect(rest).toContain(`--sweep-grey:var(--${grey});transition:none;`);
      expect(sweep).toContain("transition:--sweep-greyvar(--duration-base)");
    } else expect(sweep).toContain(`var(--${grey})0%`);
  });
});

describe("the thinking phrase after a rest", () => {
  const startedAt = 1_000_000 - 37_500;
  const phrase = () => document.querySelector<HTMLElement>(".zeros-gibberish-thinking")!;
  const show = (scope: boolean) => act(() => root.render(createElement(ActivityScope.Provider, { value: scope },
    createElement(ActivityShimmer, { startedAt, gibberish: true }))));
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const said = (step: number) => gibberishThinking(startedAt, step);

  it("keeps its words, starts its light from the left, and changes when that light has left", () => {
    show(true);
    // 37.5 s in: the thirteenth phrase, halfway through.
    expect([phrase().textContent, phrase().style.animationDelay]).toEqual([said(12), "-1500ms"]);
    pass(1_500); expect(phrase().textContent).toBe(said(13));
    pass(1_000);
    front(false);
    expect([phrase().hasAttribute("data-resting"), phrase().textContent]).toEqual([true, said(13)]);
    pass(60_000); expect(phrase().textContent).toBe(said(13));
    front(true);
    expect([phrase().hasAttribute("data-resting"), phrase().textContent, phrase().style.animationDelay]).toEqual([false, said(13), ""]);
    pass(GIBBERISH_THINKING_MS - 1); expect(phrase().textContent).toBe(said(13));
    pass(1); expect(phrase().textContent).toBe(said(14));
    pass(GIBBERISH_THINKING_MS); expect(phrase().textContent).toBe(said(15));
  });

  it("does the same for a chat that was out of sight", () => {
    show(true); show(false);
    expect(phrase().hasAttribute("data-resting")).toBe(true);
    pass(60_000); show(true);
    expect([phrase().textContent, phrase().style.animationDelay]).toEqual([said(12), ""]);
  });
});
