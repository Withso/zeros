// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { browserFrameName } from "../../../features/browser/browser-frame-name";
import { createBrowserTab, defaultScopeFor, type WorkbenchTab } from "../tab-model";

// A page that may have unsaved changes holds back what would lose them. Its
// own tab asks, and only that tab.

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
}));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: native.invoke,
  nativeListen: async (event: string, listener: (payload: unknown) => void) => {
    const set = native.listeners.get(event) ?? new Set();
    native.listeners.set(event, set.add(listener));
    return () => set.delete(listener);
  },
  isElectron: () => true,
  useNativeRuntime: () => ({ ready: true }),
}));
vi.mock("../../../features/team/cloud-workspace-account-access", () => ({
  useCloudWorkspaceAccountAccess: () => true,
  hasCloudWorkspaceAccountAccess: () => true,
}));
vi.mock("../../../features/agent/sessions-hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../features/agent/sessions-hooks")>()),
  useAgentSessions: () => ({}),
}));

const LOCAL = "/Users/dev/app";
const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const PAGE = "https://admin.example/emails";
const NEXT = "https://admin.example/people";
const TITLE = "This page may have changes that aren’t saved";

let host: HTMLDivElement;
let root: Root;
let scope: string;

async function mount(tabs: WorkbenchTab[], activeId = tabs[0]!.id) {
  const { useWorkspaceStore } = await import("../../../state/workspace-store");
  useWorkspaceStore.setState((state) => ({
    workbenchByScope: { ...state.workbenchByScope, [scope]: { ...defaultScopeFor(scope), tabs, activeId } },
  }) as never);
  const { BrowserTab } = await import("../tabs/browser-tab");
  const { TooltipProvider } = await import("../../../shared/ui/primitives");
  const { BrowserNoticeHostContext } = await import("../../../features/browser/browser-frame-notices");
  const { BrowserNoticeStack } = await import("../../../features/browser/browser-notice-stack");
  const { browserNoticeTabHost } = await import("../../../features/browser/browser-notice-store");
  function Tabs() {
    const composition = useWorkspaceStore((state) => state.workbenchByScope[scope]!);
    return composition.tabs
      .filter((tab) => tab.type === "browser")
      .map((tab) =>
        createElement(
          BrowserNoticeHostContext.Provider,
          { key: tab.id, value: { scope, tabId: tab.id } },
          createElement(
            "div",
            { "data-tab": tab.id },
            createElement(BrowserTab, { tab, active: tab.id === composition.activeId, scope }),
            createElement(BrowserNoticeStack, {
              host: browserNoticeTabHost(scope, tab.id),
              hidden: tab.id !== composition.activeId,
            }),
          ),
        ),
      );
  }
  await act(async () => root.render(createElement(TooltipProvider, null, createElement(Tabs))));
  return {
    tab: (id: string) => useWorkspaceStore.getState().workbenchByScope[scope]!.tabs.find((tab) => tab.id === id),
    show: (id: string) =>
      act(async () => useWorkspaceStore.getState().dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id, scope })),
  };
}
const emit = (event: string, frameName: string, payload: object = {}) =>
  act(async () => {
    for (const listener of native.listeners.get(event) ?? []) listener({ frameName, ...payload });
  });
const arrive = (frameName: string, url: string) =>
  emit("browser-frame-navigated", frameName, { url, title: "Page", loading: false });
const inTab = (id: string) => host.querySelector(`[data-tab="${id}"]`)!;
// The card a person can still use; an answered one fades out, inert.
const card = (id: string) =>
  [...inTab(id).querySelectorAll('[data-slot="browser-bottom-card"]')].find((node) => !node.closest("[inert]")) ?? null;
const cardButtons = (id: string) => [...(card(id)?.querySelectorAll("button") ?? [])];
const press = (id: string, label: string) =>
  act(async () => {
    [...inTab(id).querySelectorAll("button")]
      .find((button) => (button.getAttribute("aria-label") ?? button.textContent) === label)!
      .click();
  });
const address = (id: string) => inTab(id).querySelector<HTMLInputElement>('input[aria-label="Browser URL"]')!;
async function goTo(id: string, url: string) {
  const input = address(id);
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, url);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.form!.requestSubmit());
}
const controls = () =>
  native.invoke.mock.calls
    .filter(([command]) => command === "browser:control-iframe")
    .map(([, args]) => {
      const { frameName: _frameName, ...rest } = args!;
      return rest;
    });

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  native.invoke.mockReset();
  native.invoke.mockResolvedValue({ ok: true });
  native.listeners.clear();
  (await import("../../../features/browser/browser-notice-store")).resetBrowserNoticesForTests();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe.each([["Local", LOCAL], ["cloud", CLOUD]])("a page with unsaved changes in a %s workspace", (_name, folder) => {
  let tab: WorkbenchTab;
  let frameName: string;
  let view: Awaited<ReturnType<typeof mount>>;

  // PAGE is the middle of three, so Back and Forward both lead somewhere.
  beforeEach(async () => {
    scope = folder;
    tab = createBrowserTab({ url: "https://admin.example/" });
    frameName = browserFrameName(tab.id, folder);
    view = await mount([tab]);
    await arrive(frameName, "https://admin.example/");
    for (const url of [PAGE, NEXT]) {
      await goTo(tab.id, url);
      await arrive(frameName, url);
    }
    await press(tab.id, "Back");
    await arrive(frameName, PAGE);
    expect(view.tab(tab.id)?.url).toBe(PAGE);
    native.invoke.mockClear();
  });

  const actions: Array<[string, () => Promise<void>, string]> = [
    ["Reload", () => press(tab.id, "Reload"), PAGE],
    ["Back", () => press(tab.id, "Back"), "https://admin.example/"],
    ["Forward", () => press(tab.id, "Forward"), NEXT],
    ["a new address", () => goTo(tab.id, "https://docs.example/"), "https://docs.example/"],
  ];
  /** Main answers with the action it was given. */
  const hold = async () => {
    const { leave: _leave, ...ask } = controls().at(-1)!;
    await emit("browser-frame-leave", frameName, ask);
    await arrive(frameName, PAGE);
  };

  it.each(actions)("%s shows the card on the page it was on; Stay ends it", async (_label, run) => {
    await run();
    await hold();
    expect(card(tab.id)?.textContent).toBe(`${TITLE}LeaveStay`);
    expect(cardButtons(tab.id).map((button) => button.textContent)).toEqual(["Leave", "Stay"]);
    expect(address(tab.id).value).toBe(PAGE);
    expect(view.tab(tab.id)?.url).toBe(PAGE);
    expect(inTab(tab.id).querySelector('button[aria-label="Stop"]')).toBeNull();

    await press(tab.id, "Stay");
    expect(card(tab.id)).toBeNull();
    expect(controls()).toHaveLength(1);
    expect(address(tab.id).value).toBe(PAGE);
    // History is as it was: both ways still lead where they did.
    await press(tab.id, "Forward");
    expect(address(tab.id).value).toBe(NEXT);
  });

  it.each(actions)("Leave repeats %s once, on a double click too", async (_label, run, target) => {
    await run();
    await hold();
    const leave = cardButtons(tab.id)[0]!;
    await act(async () => {
      leave.click();
      leave.click();
    });
    expect(card(tab.id)).toBeNull();
    const [first, ...again] = controls();
    expect(again).toEqual([{ ...first, leave: true }]);
    await arrive(frameName, target);
    expect(address(tab.id).value).toBe(target);
    expect(view.tab(tab.id)?.url).toBe(target);
    expect(card(tab.id)).toBeNull();
  });

  it("asks for a link and a form in the page, and Leave goes on with them", async () => {
    await emit("browser-frame-leave", frameName, { action: "navigate", url: "https://docs.example/", fromPage: true });
    expect(address(tab.id).value).toBe(PAGE);
    await press(tab.id, "Leave");
    await arrive(frameName, "https://docs.example/");
    expect(view.tab(tab.id)?.url).toBe("https://docs.example/");
    await emit("browser-frame-leave", frameName, { action: "form", url: "https://docs.example/save", fromPage: true });
    await press(tab.id, "Leave");
    expect(controls()).toEqual([
      { action: "navigate", url: "https://docs.example/", leave: true },
      { action: "form" },
    ]);
  });

  it("closes the tab on Leave when the person was closing it", async () => {
    await emit("browser-frame-leave", frameName, { action: "close" });
    expect(card(tab.id)?.textContent).toContain(TITLE);
    await press(tab.id, "Stay");
    expect(view.tab(tab.id)).toBeDefined();
    await emit("browser-frame-leave", frameName, { action: "close" });
    await press(tab.id, "Leave");
    expect(view.tab(tab.id)).toBeUndefined();
  });

  it("shows no card when the page lets go", async () => {
    await press(tab.id, "Reload");
    await arrive(frameName, PAGE);
    expect(card(tab.id)).toBeNull();
  });
});

it("asks only in the tab whose page asked, which may be hidden", async () => {
  scope = LOCAL;
  const front = createBrowserTab({ url: PAGE }), behind = createBrowserTab({ url: NEXT });
  const view = await mount([front, behind], front.id);
  await arrive(`zeros-browser-${front.id}`, PAGE);
  await arrive(`zeros-browser-${behind.id}`, NEXT);
  await emit("browser-frame-leave", `zeros-browser-${behind.id}`, { action: "reload", fromPage: true });
  expect(host.querySelectorAll('[data-slot="browser-bottom-card"]')).toHaveLength(0);
  await view.show(behind.id);
  expect(card(front.id)).toBeNull();
  expect(card(behind.id)?.textContent).toContain(TITLE);
});
