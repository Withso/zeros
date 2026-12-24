// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarWorkspaceRowMeta } from "../sidebar-workspace-row-meta";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
const time = () => document.querySelector("[data-sidebar-row-time]")?.textContent;
const render = (props: { updatedAt: number; active?: boolean }) => act(() => root!.render(createElement(SidebarWorkspaceRowMeta, {
  workspace: { id: "w" }, pulls: [], status: null, cloud: false, cloudStatus: null, ...props,
})));

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-06T12:00:00Z") });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root?.unmount()); root = undefined; document.body.innerHTML = "";
  vi.useRealTimers(); vi.unstubAllGlobals();
});

// Run 7: a row read "17m" long after; the age was computed only when something else re-rendered the row.
it("ages a row's time while the sidebar is shown, with nothing else changing", async () => {
  render({ updatedAt: Date.now() - 10 * 60_000 });
  expect(time()).toBe("10m");
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(time()).toBe("11m");
  await act(async () => { await vi.advanceTimersByTimeAsync(50 * 60_000); });
  expect(time()).toBe("1h");
});

it("keeps a hidden sidebar's rows off the clock", async () => {
  render({ updatedAt: Date.now() - 10 * 60_000, active: false });
  expect(time()).toBe("10m");
  await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
  expect(time()).toBe("10m");
  expect(vi.getTimerCount()).toBe(0);
});

it("identifies a machine by icon and name, replacing the clock while offline", () => {
  const show = (connected: boolean, paused?: true) => act(() => root!.render(createElement(SidebarWorkspaceRowMeta, {
    workspace: { id: "w" }, pulls: [], status: null, cloud: false, cloudStatus: null,
    updatedAt: Date.now() - 29 * 60_000, machine: { name: "studio-linux", connected, ...(paused && { paused }) },
  })));
  show(true);
  expect(document.querySelector("svg.lucide-server")).not.toBeNull();
  expect(document.body.textContent).toBe("studio-linux·29m");
  show(false);
  expect(document.body.textContent).toBe("studio-linux·Offline");
  show(false, true);
  expect(document.body.textContent).toBe("studio-linux·Paused by Zeros");
  expect(vi.getTimerCount()).toBe(0);
  render({ updatedAt: Date.now() - 29 * 60_000 });
  expect(document.querySelector('svg[aria-label="This Mac"]')).not.toBeNull();
  expect(document.body.textContent).toBe("29m");
});
