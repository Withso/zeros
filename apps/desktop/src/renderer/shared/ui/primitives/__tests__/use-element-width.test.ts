// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useElementWidth } from "../../use-element-width";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Callback = (entries: { contentRect: { width: number }; borderBoxSize?: { inlineSize: number }[] }[]) => void;
const observers: { callback: Callback; disconnect: ReturnType<typeof vi.fn> }[] = [];
const frames: FrameRequestCallback[] = [];
let host: HTMLDivElement;
let root: Root;
let seen: (number | null)[];

function Probe({ enabled = true }: { enabled?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const width = useElementWidth(ref, { enabled });
  seen.push(width);
  return createElement("div", { ref, "data-width": width ?? "" });
}

beforeEach(() => {
  observers.length = 0;
  frames.length = 0;
  seen = [];
  vi.stubGlobal("ResizeObserver", class {
    disconnect = vi.fn();
    constructor(callback: Callback) { observers.push({ callback, disconnect: this.disconnect }); }
    observe() {}
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1000);
  // A transformed ancestor scales the bounding rect but not the border box.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 970 } as DOMRect);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const resize = (width: number) => observers.at(-1)!.callback([{ contentRect: { width }, borderBoxSize: [{ inlineSize: width }] }]);

describe("useElementWidth", () => {
  it("measures the layout border box before paint, then batches resizes to one update per frame", () => {
    act(() => root.render(createElement(Probe)));
    expect(host.querySelector("div")!.dataset.width).toBe("1000");
    const renders = seen.length;
    resize(900);
    resize(860);
    expect(frames).toHaveLength(1);
    act(() => frames.shift()!(0));
    expect(host.querySelector("div")!.dataset.width).toBe("860");
    expect(seen.length).toBe(renders + 1);
  });

  it("stops observing while disabled and keeps the last width", () => {
    act(() => root.render(createElement(Probe)));
    act(() => root.render(createElement(Probe, { enabled: false })));
    expect(observers[0]!.disconnect).toHaveBeenCalled();
    expect(host.querySelector("div")!.dataset.width).toBe("1000");
  });
});
