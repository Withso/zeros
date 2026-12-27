// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ShellFrame } from "../shell-frame";
import { resetSidebarCollapsedForTests, setSidebarCollapsed, sidebarCollapsed } from "../sidebar-collapsed";
import { enterPeekIcon, PEEK_INTENT_MS, resetSidebarPeekForTests, sidebarPeekPhase, toggleSidebar } from "../sidebar-peek";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement, root: Root;
const show = (sidebarAvailable: boolean) => act(() => root.render(createElement(ShellFrame, { sidebar: null, sidebarNavActive: false, sidebarAvailable, children: null })));
const press = () => act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", metaKey: true, bubbles: true, cancelable: true })); });
/** The menu's entry, and its key where the window's page doesn't see the press. */
const ways = { key: press, menu: () => act(() => toggleSidebar()) };

beforeEach(() => {
  resetSidebarPeekForTests();
  resetSidebarCollapsedForTests();
  setSidebarCollapsed(false);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

for (const [name, toggle] of Object.entries(ways)) {
  it(`hides and shows the sidebar by ${name}`, () => {
    show(true);
    toggle();
    expect(sidebarCollapsed()).toBe(true);
    toggle();
    expect(sidebarCollapsed()).toBe(false);
  });

  it(`changes nothing by ${name} on a page without a sidebar, also not for the next page`, () => {
    show(false);
    toggle();
    show(true);
    expect(sidebarCollapsed()).toBe(false);
    toggle();
    expect(sidebarCollapsed()).toBe(true);
  });

  it(`keeps a list that only peeks out, by ${name}`, () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    setSidebarCollapsed(true, { instant: true });
    show(true);
    act(() => { enterPeekIcon(); vi.advanceTimersByTime(PEEK_INTENT_MS); vi.advanceTimersToNextFrame(); vi.advanceTimersToNextFrame(); });
    expect(sidebarPeekPhase()).toBe("open");
    toggle();
    expect([sidebarCollapsed(), sidebarPeekPhase()]).toEqual([false, "docking-start"]);
  });
}
