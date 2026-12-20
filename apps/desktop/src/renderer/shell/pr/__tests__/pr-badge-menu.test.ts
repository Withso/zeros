// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const f = vi.hoisted(() => ({ open: vi.fn(async () => {}), copied: [] as string[] }));
vi.mock("../../../platform/app", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  shellOpenUrl: f.open,
}));
vi.mock("../../../platform/external-links", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isMacPlatform: () => true,
}));

import { PrPill } from "../pr-pill";
import { ViewPrChip } from "../pr-status-island";
import { SidebarPrMarks } from "../../sidebar-workspace-row-meta";

const URL = "https://github.com/acme/web/pull/42";

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  f.open.mockClear();
  f.copied.length = 0;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { f.copied.push(text); } },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

const rightClick = (node: Element) =>
  act(() => {
    node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  });
const items = () => Array.from(document.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent);
const choose = async (label: string) => {
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((node) => node.textContent === label)!;
  await act(async () => item.click());
};

describe("PR badge menu", () => {
  it("the #N pill offers Copy link, Copy PR number and Open on GitHub, without the row's own menu", async () => {
    const rowMenu = vi.fn();
    act(() => root.render(createElement("div", { onContextMenu: rowMenu },
      createElement(PrPill, { number: 42, url: URL, tone: "open" }))));
    rightClick(host.querySelector("a")!);
    expect(items()).toEqual(["Copy link", "Copy PR number", "Open on GitHub"]);
    expect(rowMenu).not.toHaveBeenCalled();
    await choose("Copy PR number");
    expect(f.copied).toEqual(["#42"]);
    rightClick(host.querySelector("a")!);
    await choose("Copy link");
    expect(f.copied).toEqual(["#42", URL]);
    rightClick(host.querySelector("a")!);
    await choose("Open on GitHub");
    expect(f.open).toHaveBeenCalledWith(URL);
  });

  it("a sidebar PR mark has the same menu", () => {
    act(() => root.render(createElement(SidebarPrMarks, {
      groups: [{ tone: "open", pulls: [{ number: 42, url: URL, repository: null, tone: "open" }] }],
      layout: "single",
    })));
    rightClick(host.querySelector("[data-pr-mark]")!);
    expect(items()).toEqual(["Copy link", "Copy PR number", "Open on GitHub"]);
  });

  it("a mark for several pull requests lists each one", () => {
    act(() => root.render(createElement(SidebarPrMarks, {
      groups: [{ tone: "open", pulls: [
        { number: 1, url: "https://github.com/acme/api/pull/1", repository: "acme/api", tone: "open" },
        { number: 2, url: "https://github.com/acme/web/pull/2", repository: "acme/web", tone: "open" },
      ] }],
      layout: "single",
    })));
    rightClick(host.querySelector("[data-pr-mark]")!);
    expect(items()).toEqual(["acme/api #1", "acme/web #2"]);
  });
});

describe("View PR chip", () => {
  const render = (onShow: () => void) =>
    act(() => root.render(createElement(ViewPrChip, { prNumber: 42, url: URL, className: "", onShow })));
  const chip = () => host.querySelector<HTMLButtonElement>("[data-pr-view-chip]")!;

  it("a plain click shows Review; ⌘-click and middle-click open GitHub", () => {
    const onShow = vi.fn();
    render(onShow);
    act(() => chip().dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 })));
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(f.open).not.toHaveBeenCalled();
    act(() => chip().dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, metaKey: true })));
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(f.open).toHaveBeenCalledWith(URL);
    act(() => chip().dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })));
    expect(f.open).toHaveBeenCalledTimes(2);
    expect(onShow).toHaveBeenCalledTimes(1);
  });

  it("right-click opens the PR badge menu", () => {
    render(vi.fn());
    rightClick(chip());
    expect(items()).toEqual(["Copy link", "Copy PR number", "Open on GitHub"]);
  });
});
