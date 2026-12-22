// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import { TooltipProvider } from "../../shared/ui/primitives";
import { forgetRemoteWorkspaceRow, publishRemoteWorkspaceRow } from "../../state/use-projects";
import type { ShellTab } from "../shell-tabs-model";
import { ShellTabStrip } from "../shell-tab-strip";

const target = { hostId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const row = remoteWorkspaceRow(target, { title: null, branch: "zeros/w-1" });
const tabs = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../shell-tabs-store", async original => ({
  ...await original<typeof import("../shell-tabs-store")>(),
  useShellTabs: () => ({ tabs: tabs.list, activeId: "t1" }),
}));
vi.hoisted(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root;
beforeEach(() => {
  // jsdom has none.
  Element.prototype.getAnimations ??= () => [];
  tabs.list = [{ id: "t1", destination: { kind: "workspace", folder: row.id } } as ShellTab];
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  forgetRemoteWorkspaceRow(row.id);
  document.body.innerHTML = "";
});

it("names another computer's workspace as the sidebar does, with a server", async () => {
  await act(async () => root.render(createElement(TooltipProvider, { children: createElement(ShellTabStrip) })));
  const tab = document.querySelector("[role=tab]")!;
  expect(tab.textContent).toBe("Workspace");
  await act(async () => publishRemoteWorkspaceRow(row));
  expect(tab.textContent).toBe("zeros/w-1");
  await act(async () => publishRemoteWorkspaceRow({ ...row, title: "Fix the login" }));
  expect(tab.getAttribute("title")).toBe("Fix the login");
  expect(tab.querySelector(".lucide-server")?.getAttribute("aria-label")).toBe("Another computer");
  expect(tab.querySelector(".lucide-laptop")).toBeNull();
});
