// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesignFrameDocumentWire } from "../../../platform/git";

const native = vi.hoisted(() => ({ active: true, invoke: vi.fn() }));
vi.mock("../../../platform/runtime", async (original) => ({ ...await original<object>(),
  isNativeRuntime: () => native.active, useNativeRuntime: () => ({ ready: native.active }), nativeInvoke: native.invoke }));
// jsdom's frames take no message port.
vi.mock("../../../platform/bridge/design-frame-runtime", async (original) => ({ ...await original<object>(),
  connectDesignFrameRuntime: () => ({ destroy: () => {}, supports: () => false, setTheme: async () => {}, cancelCaptures: () => {} }) }));

import { DesignFrameRuntimeIframe } from "../design-frame-runtime-iframe";
import { designFrameDocumentCache, designFrameDocumentKey } from "../state/design-workspace-cache";

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const frame = { file: "home.html", title: "Home", width: 100, height: 100, x: 0, y: 0, z: 0, nodeCount: 1, modifiedAt: 1, sourceVersion: "a".repeat(24) };
const html = "<!doctype html><html><body>Home<script>window.ran = true</script></body></html>";
const address = "zeros-artifact://artifact/" + "a".repeat(64);
let root: Root, host: HTMLElement;

async function show(workspaceId: string) {
  designFrameDocumentCache.setData(designFrameDocumentKey(workspaceId, frame.file, frame.sourceVersion), { ...frame, source: html, srcDoc: html, tree: [] } as DesignFrameDocumentWire);
  await act(async () => root.render(createElement(DesignFrameRuntimeIframe, { workspaceId, protocolCapability: null, folder: workspaceId,
    frame, active: true, retiring: false, selected: true, selectedNodeIds: [], autoCapture: false, theme: null, baseTheme: null } as never)));
  return host.querySelector("iframe")!;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  designFrameDocumentCache.clear();
  native.active = true;
  native.invoke.mockReset().mockImplementation(async (command: string) => command === "artifact_open" ? address : undefined);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("shows a cloud frame's live document from the app's own address, where its script may run, and releases it", async () => {
  const shown = await show(CLOUD);
  expect(native.invoke).toHaveBeenCalledWith("artifact_open", { html, kind: "design" });
  expect(shown.getAttribute("src")).toBe(address);
  expect(shown.hasAttribute("srcdoc")).toBe(false);
  expect(shown.getAttribute("sandbox")).toBe("allow-scripts");
  act(() => root.unmount());
  expect(native.invoke).toHaveBeenCalledWith("artifact_close", { url: address });
  root = createRoot(host);
});

it("keeps the document in the frame where the app has no address for it", async () => {
  native.active = false;
  expect((await show(CLOUD)).srcdoc).toBe(html);
  expect(native.invoke).not.toHaveBeenCalled();
});
