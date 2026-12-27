// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesignCanvasFrameWire, DesignWorkspaceSnapshotWire } from "../../../platform/git";

const drawn = vi.hoisted(() => [] as string[]);
vi.mock("../../../platform/bridge/active-bridge", () => ({ getActiveBridge: () => null, onActiveBridgeConnected: () => () => {} }));
vi.mock("../../../platform/bridge/design-frame-runtime", () => ({ designFrameRuntime: vi.fn(), waitForDesignFrameRuntime: vi.fn(async () => null) }));
// Every draw of a frame asks this once, so it counts the frames drawn.
vi.mock("../state/design-component-parts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/design-component-parts")>();
  return { ...actual, designFrameMissingComponents: (frame: DesignCanvasFrameWire) => {
    drawn.push(frame.file);
    return actual.designFrameMissingComponents(frame);
  } };
});

import { DesignCanvas } from "../design-canvas";
import type { DesignRuntimeSnapshot } from "@zeros/protocol/design-runtime";
import { useDesignRuntimeStore } from "../state/design-runtime-store";
import { bindDesignWorkspacePages, resetDesignWorkspaceUiForTests, useDesignWorkspaceUiStore } from "../state/design-workspace-ui";

const files = Array.from({ length: 8 }, (_, index) => `page/f${index}.html`);
const frame = (file: string, change: Partial<DesignCanvasFrameWire> = {}): DesignCanvasFrameWire => ({ file, pageId: "page", frameId: file.slice(5, 7),
  title: file.slice(5, 7), kind: "frame", x: files.indexOf(file) * 200, y: 0, width: 100, height: 100, z: 0, nodeCount: 1, modifiedAt: 1,
  sourceVersion: "a".repeat(24), ...change });
const snapshot = (frames: DesignCanvasFrameWire[]): DesignWorkspaceSnapshotWire => ({ protocolCapability: null, directoryId: "design_test", directory: "/repo/design",
  pages: [{ id: "page", title: "Page", folder: "page", frameFiles: files, frameIds: files.map(file => file.slice(5, 7)) }], frames, tokens: [],
  tokenSourceVersion: "tokens", assets: [], lint: { workspacePath: "/repo", checkedFiles: [], violations: [], healedOids: 0 } });

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 2000, 800));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); resetDesignWorkspaceUiForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function openCanvas(workspaceId: string, frames = files.map(file => frame(file))) {
  bindDesignWorkspacePages(workspaceId, "design_test", snapshot(frames).pages!);
  const props = { workspaceId, folder: "/repo", loading: false, error: null, refresh: () => {}, active: true, allowPassiveSelection: false, canvasBackground: "black",
    onDeleteFrame: async () => {}, zoomActionsRef: { current: null } };
  const show = (next: DesignCanvasFrameWire[]) => act(async () => root.render(createElement(DesignCanvas, { ...props, snapshot: snapshot(next) })));
  await show(frames);
  await act(async () => useDesignWorkspaceUiStore.getState().setSelection(workspaceId, files[0]!, null, undefined, { frameSelected: true }));
  const drawnBy = async (change: () => unknown) => { drawn.length = 0; await act(async () => { await change(); }); return [...new Set(drawn)].sort(); };
  return { show, drawnBy, frames };
}

it.each(["local", "cloud://organization/workspace"])("draws only the frames a camera move, a selection or a change concerns in %s", async workspaceId => {
  const { show, drawnBy, frames } = await openCanvas(workspaceId);
  const ui = useDesignWorkspaceUiStore.getState();
  expect(container.querySelectorAll("[data-design-canvas-world] > [data-design-frame]")).toHaveLength(files.length);
  // Only the selected frame's handles follow the zoom.
  expect(await drawnBy(() => ui.setViewport(workspaceId, { zoom: 0.5, panX: 40, panY: 30 }))).toEqual([files[0]]);
  expect(await drawnBy(() => ui.setSelection(workspaceId, files[3]!, null, undefined, { frameSelected: true }))).toEqual([files[0], files[3]]);
  expect(container.querySelector(`[data-design-frame="${files[3]}"]`)!.hasAttribute("data-design-frame-selected")).toBe(true);
  const changed = frames.map(entry => entry.file === files[5] ? frame(entry.file, { title: "New name", x: 77 }) : entry);
  expect(await drawnBy(() => show(changed))).toEqual([files[3], files[5]]);
  const article = container.querySelector<HTMLElement>(`[data-design-frame="${files[5]}"]`)!;
  expect(article.style.left).toBe("77px");
  expect(article.querySelector("[data-design-frame-name]")!.textContent).toBe("New name");
});

it("draws a main component's copies again when the main gets a new name", async () => {
  const main = frame(files[2]!, { title: "Card", componentIdentity: { kind: "main" } } as Partial<DesignCanvasFrameWire>);
  const copy = frame(files[4]!, { componentIdentity: { kind: "instance", nodeId: "host" },
    instances: { key: "0".repeat(16), hosts: { host: { component: "card", attributes: {} } },
      components: { card: { elements: [], reach: {}, file: files[2]!, frame: true } } } } as unknown as Partial<DesignCanvasFrameWire>);
  const frames = files.map(file => file === main.file ? main : file === copy.file ? copy : frame(file));
  const { show, drawnBy } = await openCanvas("local", frames);
  const name = (file: string) => container.querySelector(`[data-design-frame="${file}"] [data-design-frame-name]`)!.textContent;
  expect([name(main.file), name(copy.file)]).toEqual(["Card/Default", "Card/Default"]);
  expect(await drawnBy(() => show(frames.map(entry => entry === main ? { ...main, title: "Tile" } : entry)))).toEqual([files[0], main.file, copy.file]);
  expect([name(main.file), name(copy.file)]).toEqual(["Tile/Default", "Tile/Default"]);
});

it("draws only the selected and the hovered frame when a modifier is held", async () => {
  const { drawnBy } = await openCanvas("local");
  const runtime = useDesignRuntimeStore.getState();
  runtime.publishSnapshot("local", "/repo", files[6]!, { frame: files[6]!, sourceVersion: "a".repeat(24), tree: [] } as unknown as DesignRuntimeSnapshot, "a".repeat(24));
  await act(async () => runtime.setHoveredNode("local", files[6]!, "layer"));
  const hold = (keys: KeyboardEventInit) => drawnBy(() => window.dispatchEvent(new KeyboardEvent("keyup", keys)));
  expect(await hold({ altKey: true })).toEqual([files[0]]);
  // ⌘ also shows the structure of the hovered layer.
  expect(await hold({ metaKey: true })).toEqual([files[0], files[6]]);
  expect(await hold({})).toEqual([files[0], files[6]]);
});

it("selects nothing with ⇧⌘A, which archives the workspace, and keeps ⌘A for itself", async () => {
  await openCanvas("local");
  container.querySelector<HTMLElement>("[data-design-canvas-viewport]")!.focus();
  const press = (shiftKey: boolean) => {
    const event = new KeyboardEvent("keydown", { key: "a", code: "KeyA", metaKey: true, shiftKey, bubbles: true, cancelable: true });
    act(() => { document.activeElement!.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  expect([press(false), press(true)]).toEqual([true, false]);
});
