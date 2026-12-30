// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBrowserTab, defaultScopeFor, type WorkbenchTab } from "../tab-model";

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  electron: true,
}));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: native.invoke,
  isElectron: () => native.electron,
}));
vi.mock("../../../features/agent/sessions-hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../features/agent/sessions-hooks")>()),
  useAgentSessions: () => ({}),
}));
vi.mock("../../terminal/terminal-tab-indicators", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../terminal/terminal-tab-indicators")>()),
  useTerminalTabIndicators: () => ({}),
}));
vi.mock("../new-tab-menu", () => ({ WorkbenchNewTabMenu: () => null }));

const LOCAL = "/Users/dev/app";
const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
let host: HTMLDivElement;
let root: Root;

async function strip(folder: string, tabs: WorkbenchTab[]) {
  const { useWorkspaceStore, workbenchScopeKey } = await import("../../../state/workspace-store");
  const { WorkbenchTabStrip } = await import("../tab-strip");
  const { TooltipProvider } = await import("../../../shared/ui/primitives");
  const scope = workbenchScopeKey(useWorkspaceStore.getState());
  const home = defaultScopeFor(scope);
  const all = [...home.tabs, ...tabs];
  const activeId = home.tabs[0]!.id;
  await act(async () =>
    useWorkspaceStore.setState((state) => ({
      workbenchByScope: { ...state.workbenchByScope, [scope]: { ...home, tabs: all, activeId } },
    }) as never),
  );
  function Strip() {
    const composition = useWorkspaceStore((state) => state.workbenchByScope[scope]!);
    return createElement(WorkbenchTabStrip, {
      tabs: composition.tabs, activeId: composition.activeId, folderKey: folder, workspaceId: null,
    });
  }
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(Strip))));
  const state = () => useWorkspaceStore.getState().workbenchByScope[scope]!;
  return {
    has: (tab: WorkbenchTab) => state().tabs.some((entry) => entry.id === tab.id),
    active: () => state().activeId,
    close: (tab: WorkbenchTab) =>
      host.querySelector<HTMLButtonElement>(`button[aria-label="Close ${tab.title}"]`)!,
  };
}
const asked = () => native.invoke.mock.calls.filter(([command]) => command === "browser:control-iframe");

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  native.electron = true;
  native.invoke.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe.each([["Local", LOCAL], ["cloud", CLOUD]])("the ✕ of a Browser tab in a %s workspace", (_name, folder) => {
  it("asks the page once, and brings the tab forward when it holds on", async () => {
    const tab = createBrowserTab({ url: "https://admin.example/" });
    let answer!: (value: unknown) => void;
    native.invoke.mockImplementation((command) =>
      command === "browser:control-iframe" ? new Promise((resolve) => (answer = resolve)) : Promise.resolve(undefined));
    const view = await strip(folder, [tab]);
    const close = view.close(tab);
    await act(async () => {
      close.click();
      close.click();
    });
    expect(asked()).toEqual([
      ["browser:control-iframe", { frameName: `zeros-browser-${tab.id}`, action: "close" }],
    ]);
    expect(view.has(tab)).toBe(true);
    expect(view.active()).not.toBe(tab.id);
    await act(async () => answer({ ok: true, held: true }));
    expect(view.has(tab)).toBe(true);
    expect(view.active()).toBe(tab.id);
    // After Stay the ✕ asks again; a page that lets go then closes.
    await act(async () => close.click());
    await act(async () => answer({ ok: true, held: false }));
    expect(view.has(tab)).toBe(false);
  });

  it("closes when the page can't be asked", async () => {
    const tab = createBrowserTab({ url: "https://admin.example/" });
    native.invoke.mockRejectedValue(new Error("gone"));
    const view = await strip(folder, [tab]);
    await act(async () => view.close(tab).click());
    expect(view.has(tab)).toBe(false);
  });
});

it("closes a blank tab at once", async () => {
  native.invoke.mockResolvedValue(undefined);
  const tab = createBrowserTab();
  const view = await strip(LOCAL, [tab]);
  act(() => view.close(tab).click());
  expect(view.has(tab)).toBe(false);
  expect(asked()).toEqual([]);
});

it("asks a page of another computer where that is kept, and never this Mac's own", async () => {
  const { remoteScopedId, remoteWorkspaceKey } = await import("@zeros/protocol/remote-host");
  const { setRemoteRouter } = await import("../../../platform/bridge/remote-router");
  const { useWorkspaceStore } = await import("../../../state/workspace-store");
  const at = { hostId: "33333333-3333-4333-8333-333333333333", workspaceId: "44444444-4444-4444-8444-444444444444" }, folder = remoteWorkspaceKey(at), before = useWorkspaceStore.getState();
  setRemoteRouter({ opensPages: () => true, connected: () => true, claims: () => false } as never);
  await act(async () => before.dispatch({ type: "ADD_CHAT", chat: { id: remoteScopedId(at, "55555555-5555-4555-8555-555555555555"), folder, agentId: "claude", title: "Cart" } as never }));
  try {
    const tab = createBrowserTab({ url: "http://localhost:5173/" }), answers = [false, true];
    native.invoke.mockImplementation(async (command) => command === "remote_hosts_page" ? answers.shift() : undefined);
    const view = await strip(folder, [tab]), pages = () => native.invoke.mock.calls.filter(([command]) => command === "remote_hosts_page" || command.startsWith("browser:"));
    await act(async () => view.close(tab).click());
    expect([view.has(tab), view.active()]).toEqual([true, tab.id]);
    await act(async () => view.close(tab).click());
    expect(view.has(tab)).toBe(false);
    const asks = ["remote_hosts_page", { do: "closing", tab: `zeros-browser-elsewhere:${tab.id}` }];
    expect(pages()).toEqual([asks, asks]);
  } finally {
    await act(async () => root.render(null));
    setRemoteRouter(null);
    await act(async () => useWorkspaceStore.setState(before, true));
  }
});
