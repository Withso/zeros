// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PullTrack, pullPast, pullRate, pullReach, type PullTrackProps } from "../pull-track";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const rect = (left: number, width: number) => ({ x: left, left, width, right: left + width, y: 0, top: 0, height: 28, bottom: 28, toJSON: () => ({}) }) as DOMRect;
const render = (props: Partial<PullTrackProps> = {}) => act(() => root.render(createElement("div", null,
  createElement(PullTrack, { from: 50, value: 50, min: 0, max: 100, ...props }),
  createElement("span", { "data-pull-name": "" }, "Gap"),
  createElement("span", { "data-pull-value": "" }, "50"))));
const part = (name: string) => host.querySelector<HTMLElement>(`[data-pull-${name}]`)!;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  // A row at 100, its track 228 wide, the name to 140 and the value from 280.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.hasAttribute("data-pull-name") ? rect(108, 32) : this.hasAttribute("data-pull-value") ? rect(280, 48) : rect(100, 228);
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe("a pulled value", () => {
  const range = { min: 0, max: 100, rate: pullRate(232, 0, 100) };

  it("moves its grip exactly as far as the hand", () => {
    expect(range.rate * 220).toBeCloseTo(100);
    expect(range.rate * 22).toBeCloseTo(10);
  });

  it("starts at the value and is back at it around the start", () => {
    expect([-2, 0, 3].map(pullReach).map(Math.abs)).toEqual([0, 0, 0]);
    expect([pullReach(23), pullReach(-23)]).toEqual([20, -20]);
  });

  it("says how far the hand is past an end", () => {
    expect(pullPast(100 + 30 * range.rate, range)).toBeCloseTo(30);
    expect(pullPast(-500 * range.rate, range)).toBeCloseTo(-500);
    expect(pullPast(50, range)).toBe(0);
  });
});

describe("the slider of a pulled row", () => {
  it("fills up to the value, with the grip at its edge and a mark where the pull began", () => {
    render({ value: 75 });
    expect(part("fill").style.clipPath).toBe("inset(0 55px 0 0px round 6px)");
    expect(part("grip").style.transform).toBe("translateX(167px)");
    expect(part("track").querySelectorAll("b")).toHaveLength(2);
  });

  it("fills from zero where the range goes below it", () => {
    render({ from: 0, value: -50, min: -100, max: 100 });
    expect(part("fill").style.clipPath).toBe("inset(0 110px 0 63px round 6px)");
  });

  it("hides the grip and the mark behind the name and the number", () => {
    render({ from: 98, value: 98 });
    expect(part("grip").classList).toContain("opacity-0");
    expect(part("track").querySelectorAll("b")).toHaveLength(1);
    render({ from: 98, value: 50 });
    expect(part("grip").classList).not.toContain("opacity-0");
  });

  it("gives a little past an end, from its other side", () => {
    render({ value: 100, past: 40 });
    expect(part("track").style.transform).toMatch(/^scaleX\(1\.02/);
    expect(part("track").style.transformOrigin).toMatch(/^0(px)? 50%/);
    render({ value: 0, past: -40 });
    expect(part("track").style.transformOrigin).toMatch(/^100% 50%/);
  });

  it("goes at once where nothing fades, else when it has faded", () => {
    const gone = vi.fn();
    render({ onGone: gone });
    expect(gone).not.toHaveBeenCalled();
    render({ onGone: gone, leaving: true });
    expect(gone).toHaveBeenCalledTimes(1);
  });
});
