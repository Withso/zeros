// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Workspace } from "../../platform/git";
import { NO_SIGNAL, type SidebarWorkspaceSignal } from "../sidebar-view-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const native = vi.hoisted(() => ({ electron: true, invokes: [] as Array<{ cmd: string; args: unknown }> }));
vi.mock("../../platform/runtime", () => ({
  isElectron: () => native.electron,
  nativeInvoke: async (cmd: string, args: unknown) => { native.invokes.push({ cmd, args }); return true; },
}));

import { dockBadgeCount, resetDockBadgeForTests, useDockBadge } from "../dock-badge";

const workspace = (id: string) => ({ id, path: `/repo/${id}` }) as Workspace;
const signal = (patch: Partial<SidebarWorkspaceSignal>): SidebarWorkspaceSignal => ({ ...NO_SIGNAL, ...patch });

describe("the Dock badge count", () => {
  it("counts Done and Failed once each, excluding machine and setup failures", () => {
    const rows = ["done", "failed", "cloud", "setup"].map(workspace);
    expect(dockBadgeCount(rows, ({ id }) => signal({
      unread: id === "done" ? true : "failed", setupFailed: id === "setup", cloudError: id === "cloud",
    }))).toBe(2);
  });

  it("counts one per workspace that reads Done or waits on you, Local and cloud alike", () => {
    const signals: Record<string, SidebarWorkspaceSignal> = {
      done: signal({ unread: true }),
      input: signal({ awaiting: "input", working: true }),
      approval: signal({ awaiting: "approval" }),
      plan: signal({ awaiting: "plan" }),
      "cloud://org/ws": signal({ unread: true }),
      working: signal({ unread: true, working: true }),
      idle: NO_SIGNAL,
      draft: signal({ draft: true }),
      broken: signal({ unread: true, cloudError: true }),
      setup: signal({ awaiting: "input", setupFailed: true }),
    };
    const rows = Object.keys(signals).map(workspace);
    expect(dockBadgeCount(rows, (row) => signals[row.id]!)).toBe(5);
    expect(dockBadgeCount([], () => NO_SIGNAL)).toBe(0);
  });
});

describe("useDockBadge", () => {
  let host: HTMLDivElement;
  let root: Root;
  const Probe = ({ count }: { count: number }) => { useDockBadge(count); return null; };
  const render = (count: number) => act(() => root.render(createElement(Probe, { count })));

  beforeEach(() => {
    native.electron = true;
    native.invokes = [];
    resetDockBadgeForTests();
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(() => act(() => root.unmount()));

  it("sends each new count to main once", () => {
    render(2);
    render(2);
    render(0);
    expect(native.invokes).toEqual([
      { cmd: "notify_user_badge", args: { count: 2 } },
      { cmd: "notify_user_badge", args: { count: 0 } },
    ]);
  });

  it("does nothing outside the Mac app", () => {
    native.electron = false;
    render(3);
    expect(native.invokes).toEqual([]);
  });
});
