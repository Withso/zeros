// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBrowserTab, type WorkbenchTab } from "../tab-model";

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(),
}));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: native.invoke,
  nativeListen: async () => () => {},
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

const FOLDER = "/Users/dev/app";
let host: HTMLDivElement;
let root: Root;

async function render(tab: WorkbenchTab) {
  const { BrowserTab } = await import("../tabs/browser-tab");
  const { TooltipProvider } = await import("../../../shared/ui/primitives");
  await act(async () => {
    root.render(
      createElement(TooltipProvider, null, createElement(BrowserTab, { tab, active: true, scope: FOLDER })),
    );
  });
}

async function openMore() {
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="More browser actions"]')!;
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  return document.querySelector<HTMLElement>('[role="menu"]')!;
}
const row = (menu: HTMLElement, text: string) =>
  [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((node) => node.textContent?.includes(text))!;
const clearCalls = () =>
  native.invoke.mock.calls.filter(([command]) => command === "iframe:clear-cookies" || command === "iframe:clear-cache");

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  native.invoke.mockReset();
  native.invoke.mockResolvedValue({ ok: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Browser tab More menu", () => {
  it("dims an unavailable row and keeps its reason out of the menu", async () => {
    await render(createBrowserTab({
      url: "http://localhost:3000/",
      previewSource: { chatId: "chat-1", port: 3000 },
    }));
    const menu = await openMore();
    const window = row(menu, "Open in a separate window");
    expect(window.getAttribute("aria-disabled")).toBe("true");
    expect(menu.textContent).not.toContain("Not available for workspace previews");
    // Every row has an icon, and the toggle checks at its end.
    for (const item of menu.querySelectorAll('[role^="menuitem"]')) {
      expect(item.querySelector("svg"), item.textContent ?? "").not.toBeNull();
    }
    expect(row(menu, "Device toolbar").getAttribute("role")).toBe("menuitemcheckbox");
    expect(row(menu, "Device toolbar").getAttribute("aria-checked")).toBe("false");
  });

  it("asks before clearing cookies and states the shared scope", async () => {
    await render(createBrowserTab({ url: "http://localhost:3000/" }));
    const menu = await openMore();
    await act(async () => {
      row(menu, "Clear cookies…").click();
    });
    expect(clearCalls()).toEqual([]);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Clear cookies for every Browser tab?");
    expect(dialog.textContent).toContain("every Browser tab and preview window");
    expect(dialog.textContent).toContain("Agent browsers keep their cookies.");
    const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Clear cookies")!;
    await act(async () => {
      confirm.click();
    });
    expect(clearCalls().map(([command]) => command)).toEqual(["iframe:clear-cookies"]);
  });

  it("cancels a clear without clearing", async () => {
    await render(createBrowserTab({ url: "https://example.com/" }));
    const menu = await openMore();
    await act(async () => {
      row(menu, "Clear cache…").click();
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("You stay signed in.");
    const cancel = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
    await act(async () => {
      cancel.click();
    });
    expect(clearCalls()).toEqual([]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
