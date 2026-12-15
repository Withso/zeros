// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  REFRESH_BAR_DELAY_MS,
  RefreshBar,
} from "../../shared/ui/loading/refresh-bar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const render = (active: boolean) =>
  act(() => root.render(createElement(RefreshBar, { active, label: "Refreshing changes" })));
const bar = () => host.querySelector('[role="progressbar"]');
const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe("RefreshBar", () => {
  it("never flashes for a refresh that ends before the delay", () => {
    render(true);
    advance(REFRESH_BAR_DELAY_MS - 1);
    expect(bar()).toBeNull();
    render(false);
    advance(REFRESH_BAR_DELAY_MS);
    expect(bar()).toBeNull();
  });

  it("shows an indeterminate bar for a slow refresh and hides it when done", () => {
    render(true);
    advance(REFRESH_BAR_DELAY_MS);
    expect(bar()?.getAttribute("aria-label")).toBe("Refreshing changes");
    expect(bar()?.hasAttribute("aria-valuenow")).toBe(false);
    expect(bar()?.className).toContain("zeros-refresh-bar");
    render(false);
    expect(bar()).toBeNull();
    // The next refresh waits out the delay again.
    render(true);
    expect(bar()).toBeNull();
  });

  it("sweeps an accent gradient and holds still for reduced motion", () => {
    const css = readFileSync(resolve(process.cwd(), "styles/global/animations.css"), "utf8");
    expect(css).toMatch(/\.zeros-refresh-bar::before\s*\{[^}]*var\(--accent\)[^}]*animation:\s*zeros-refresh-bar-sweep/);
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/\.zeros-refresh-bar::before\s*\{\s*animation:\s*none/);
  });
});
