// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBrowserTab, type WorkbenchTab } from "../tab-model";

// D13: ⇧⌘D, ⌘\ and Esc belong to the Browser tab's page, never to text. A
// chord typed in the address bar or the composer stays with that field, and
// Esc leaves Design mode only from the Browser tab itself.

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(),
}));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: native.invoke,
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
let outside: HTMLTextAreaElement;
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

const button = (label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const address = () => host.querySelector<HTMLInputElement>('input[aria-label="Browser URL"]')!;
const pressed = (label: string) => button(label).getAttribute("aria-pressed") === "true";

function press(target: EventTarget, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}
const designChord = { key: "D", code: "KeyD", metaKey: true, shiftKey: true };
const canvasChord = { key: "\\", code: "Backslash", metaKey: true };

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  native.invoke.mockReset();
  native.invoke.mockResolvedValue(null);
  host = document.createElement("div");
  outside = document.createElement("textarea");
  outside.setAttribute("aria-label", "Message");
  document.body.append(host, outside);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  outside.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Browser shortcuts and text fields", () => {
  it("ignores ⇧⌘D while typing in the address bar or the composer", async () => {
    await render(createBrowserTab({ url: "http://localhost:3000/" }));
    expect(pressed("Toggle Design Mode")).toBe(false);
    const typed = press(address(), designChord);
    expect(typed.defaultPrevented).toBe(false);
    press(outside, designChord);
    expect(pressed("Toggle Design Mode")).toBe(false);
    press(document.body, designChord);
    expect(pressed("Toggle Design Mode")).toBe(true);
  });

  it("ignores ⌘\\ while typing in a text field", async () => {
    const tab = createBrowserTab({ url: "http://localhost:3000/" });
    const { useWorkspaceStore } = await import("../../../state/store");
    useWorkspaceStore.setState({
      workbenchByScope: { [FOLDER]: { tabs: [tab], activeId: tab.id } } as never,
    });
    // Canvas mode is a tab field, so read it back from the store.
    const canvasMode = () =>
      (useWorkspaceStore.getState().workbenchByScope as Record<string, { tabs: WorkbenchTab[] }>)[FOLDER]
        ?.tabs.find((entry) => entry.id === tab.id)?.canvasMode === true;
    await render(tab);
    press(address(), canvasChord);
    press(outside, canvasChord);
    expect(canvasMode()).toBe(false);
    press(button("Toggle Canvas Mode"), canvasChord);
    expect(canvasMode()).toBe(true);
  });

  it("exits Design mode with Esc only from the Browser tab", async () => {
    await render(createBrowserTab({ url: "http://localhost:3000/" }));
    press(document.body, designChord);
    expect(pressed("Toggle Design Mode")).toBe(true);
    press(address(), { key: "Escape" });
    expect(pressed("Toggle Design Mode")).toBe(true);
    press(outside, { key: "Escape" });
    expect(pressed("Toggle Design Mode")).toBe(true);
    press(button("Toggle Design Mode"), { key: "Escape" });
    expect(pressed("Toggle Design Mode")).toBe(false);
  });
});
