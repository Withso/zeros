// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBrowserTab, type WorkbenchTab } from "../tab-model";

// A local server that is down shows the tab's own state with one action, not
// Chromium's error page.

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(),
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
}));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: native.invoke,
  nativeListen: async (event: string, listener: (payload: unknown) => void) => {
    const set = native.listeners.get(event) ?? new Set();
    native.listeners.set(event, set);
    set.add(listener);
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
  // Let the listeners subscribe.
  await act(async () => {
    await Promise.resolve();
  });
}

function emit(event: string, payload: unknown) {
  act(() => {
    for (const listener of native.listeners.get(event) ?? []) listener(payload);
  });
}
const failureState = () => host.querySelector("[data-browser-load-failure]");

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  native.invoke.mockReset();
  native.invoke.mockResolvedValue(true);
  native.listeners.clear();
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

describe("Browser load failure state", () => {
  it("names a local server that isn't responding and tries again", async () => {
    const tab = createBrowserTab({ url: "http://localhost:3000/" });
    const frameName = `zeros-browser-${tab.id}`;
    await render(tab);
    emit("browser-frame-load-failed", { frameName, url: "http://localhost:3000/", errorCode: -102 });
    // Chromium then finishes loading its error page at the same address.
    emit("browser-frame-navigated", { frameName, url: "http://localhost:3000/", loading: false, title: "localhost" });
    const state = failureState();
    expect(state?.getAttribute("data-browser-load-failure")).toBe("not-responding");
    expect(state?.textContent).toContain("localhost:3000 isn’t responding");
    expect(state?.textContent).toContain("Start the dev server, then try again.");
    const buttons = state!.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.textContent).toContain("Try again");
    // Chromium's error page under it is out of reach by keyboard.
    expect(host.querySelector(`iframe[name="${frameName}"]`)?.hasAttribute("inert")).toBe(true);

    await act(async () => {
      buttons[0]!.click();
    });
    // While it tries again the state stays, busy, so Chromium's page never shows.
    expect(failureState()?.querySelector("button")?.getAttribute("aria-busy")).toBe("true");
    emit("browser-frame-navigated", { frameName, url: "http://localhost:3000/", loading: true });
    expect(failureState()).not.toBeNull();
    emit("browser-frame-navigated", { frameName, url: "http://localhost:3000/", loading: false, title: "My app" });
    expect(failureState()).toBeNull();
    expect(host.querySelector(`iframe[name="${frameName}"]`)?.hasAttribute("inert")).toBe(false);
  });

  it("clears the state when Try again loads after Stop", async () => {
    native.invoke.mockResolvedValue({ ok: true });
    const tab = createBrowserTab({ url: "http://localhost:3000/" });
    const frameName = `zeros-browser-${tab.id}`;
    await render(tab);
    emit("browser-frame-load-failed", { frameName, url: "http://localhost:3000/", errorCode: -102 });
    emit("browser-frame-navigated", { frameName, url: "http://localhost:3000/", loading: false });
    await act(async () => {
      failureState()!.querySelector("button")!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!.click();
    });
    expect(failureState()?.querySelector("button")?.hasAttribute("aria-busy")).toBe(false);
    // The frame's own stop can't cancel the reload main started; it loads.
    emit("browser-frame-navigated", { frameName, url: "http://localhost:3000/", loading: false, title: "My app" });
    expect(failureState()).toBeNull();
  });

  it("keeps the state when trying again fails too", async () => {
    const tab = createBrowserTab({ url: "http://127.0.0.1:5173/" });
    const frameName = `zeros-browser-${tab.id}`;
    await render(tab);
    emit("browser-frame-load-failed", { frameName, url: "http://127.0.0.1:5173/", errorCode: -102 });
    emit("browser-frame-navigated", { frameName, url: "http://127.0.0.1:5173/", loading: false });
    await act(async () => {
      failureState()!.querySelector("button")!.click();
    });
    emit("browser-frame-load-failed", { frameName, url: "http://127.0.0.1:5173/", errorCode: -102 });
    emit("browser-frame-navigated", { frameName, url: "http://127.0.0.1:5173/", loading: false });
    expect(failureState()?.textContent).toContain("127.0.0.1:5173 isn’t responding");
    expect(failureState()?.querySelector("button")?.hasAttribute("aria-busy")).toBe(false);
  });

  it("covers an untrusted certificate with its own state", async () => {
    const tab = createBrowserTab({ url: "https://localhost:8443/" });
    const frameName = `zeros-browser-${tab.id}`;
    await render(tab);
    emit("browser-frame-load-failed", { frameName, url: "https://localhost:8443/", errorCode: -202 });
    emit("browser-frame-navigated", { frameName, url: "https://localhost:8443/", loading: false });
    expect(failureState()?.getAttribute("data-browser-load-failure")).toBe("certificate");
    expect(failureState()?.textContent).toContain("Can’t open localhost:8443 securely");
    expect(failureState()?.textContent).toContain("Its certificate isn’t trusted.");
  });

  it("leaves other failures and other frames alone", async () => {
    const tab = createBrowserTab({ url: "https://acme.dev/" });
    const frameName = `zeros-browser-${tab.id}`;
    await render(tab);
    // A refused public site keeps Chromium's own page.
    emit("browser-frame-load-failed", { frameName, url: "https://acme.dev/", errorCode: -102 });
    emit("browser-frame-navigated", { frameName, url: "https://acme.dev/", loading: false });
    expect(failureState()).toBeNull();
    emit("browser-frame-load-failed", { frameName: "zeros-browser-other", url: "https://acme.dev/", errorCode: -105 });
    expect(failureState()).toBeNull();
  });

  it("puts Stop in Reload's place while the page loads", async () => {
    const tab = createBrowserTab({ url: "http://localhost:3000/" });
    const frameName = `zeros-browser-${tab.id}`;
    await render(tab);
    emit("browser-frame-navigated", { frameName, url: "http://localhost:3000/", loading: false });
    expect(host.querySelector('button[aria-label="Reload"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Stop"]')).toBeNull();
    emit("browser-frame-navigated", { frameName, url: "http://localhost:3000/next", loading: true });
    const stop = host.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!;
    expect(host.querySelector('button[aria-label="Reload"]')).toBeNull();
    await act(async () => {
      stop.click();
    });
    expect(native.invoke).toHaveBeenCalledWith("browser:control-iframe", expect.objectContaining({ frameName, action: "stop" }));
    expect(host.querySelector('button[aria-label="Reload"]')).not.toBeNull();
  });
});
