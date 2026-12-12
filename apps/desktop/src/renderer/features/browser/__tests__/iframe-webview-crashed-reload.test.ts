// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(async () => undefined),
}));

vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  isElectron: () => true,
  useNativeRuntime: () => ({ ready: true }),
  nativeInvoke: native.invoke,
  nativeListen: vi.fn(async () => () => undefined),
}));

import { useIframeWebview, type UseIframeWebviewResult } from "../use-iframe-webview";

const FRAME = "zeros-browser-tab-1";
const PAGE = "https://staging.acme.dev/app";
let root: Root | null = null;
let webview: UseIframeWebviewResult | null = null;

function Probe() {
  webview = useIframeWebview({ initialUrl: PAGE, frameName: FRAME });
  return createElement("iframe", {
    key: webview.frameNavigationKey,
    ref: webview.ref,
    name: FRAME,
    src: webview.frameSrc,
  });
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  native.invoke.mockReset();
  native.invoke.mockImplementation(async () => undefined);
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(createElement(Probe)));
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  webview = null;
});

describe("reloading a Browser frame main can't reach", () => {
  it("loads the page into a fresh frame when the frame's renderer is gone", async () => {
    // Main answers ok:false for a frame whose renderer process died.
    native.invoke.mockImplementation(async (command) =>
      command === "browser:control-iframe" ? { ok: false } : undefined,
    );
    const before = webview!.frameNavigationKey;
    await act(async () => webview!.reload());
    expect(native.invoke).toHaveBeenCalledWith("browser:control-iframe", {
      frameName: FRAME,
      action: "reload",
    });
    expect(webview!.frameNavigationKey).toBe(before + 1);
    expect(webview!.frameSrc).toBe(PAGE);
    expect(webview!.state.loadError ?? null).toBeNull();
  });

  it("leaves a live frame's reload to main", async () => {
    native.invoke.mockImplementation(async (command) =>
      command === "browser:control-iframe" ? { ok: true } : undefined,
    );
    const before = webview!.frameNavigationKey;
    await act(async () => webview!.reload());
    expect(webview!.frameNavigationKey).toBe(before);
  });
});
