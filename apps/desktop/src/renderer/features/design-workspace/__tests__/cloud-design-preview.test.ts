// @vitest-environment jsdom
import { dispatchFocusedDesignHistory } from "../state/design-history-commands";
import { readCanvasComposer, registerCanvasComposerHost } from "../../agent/canvas-composer-slot";
import { registerLiveChatFileStager, type ComposerFileDelivery } from "../../agent/composer-file-attachment-delivery";
import { useWorkspaceStore } from "../../../state/workspace-store";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCopyPathKey } from "../../../shell/conversation/copy-path-shortcut";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { refreshGitAfterAgentTurns, resetGitRefreshKeysForTests } from "../../../shell/use-git-refresh-key";
import type { Workspace } from "../../../platform/git";
import { DesignWorkbenchSurface } from "../design-workbench-surface";
import { DesignFrameList } from "../design-frame-picker";
import { DesignScene } from "../design-scene";
import { attachDesignScene, type SceneView } from "../design-scene-viewport";

const vm = vi.hoisted(() => ({ live: vi.fn(), board: vi.fn(), layers: vi.fn(), catalog: vi.fn(), preview: vi.fn(), active: true, repositories: ["org/app"] }));
const firstWorkspace = "cloud://4e9321a6-0f77-4c61-8a47-adcba781f634/ab0a21ca-f72f-4ec8-9065-39577c029f44";
const agentFinished = (folder = firstWorkspace) => act(async () => { refreshGitAfterAgentTurns([folder]); });
vi.mock("../design-workspace", () => ({
  DesignWorkspaceColumn: () => { throw new Error("Unexpected Local workspace mount"); },
}));
vi.mock("../../../shell/workbench/tab-status", () => ({
  WorkbenchTabToolbar: ({ children }: React.PropsWithChildren) => children,
  useWorkbenchTabActive: () => vm.active,
}));
// A VM without the desktop Design engine (direct-design-engine-v1) keeps this preview.
vi.mock("../../../platform/bridge/direct-design-engine", () => ({
  cloudDesignEngineState: () => "unavailable", connectCloudDesignEngine: async () => {}, subscribeCloudDesignEngine: () => () => {},
}));
vi.mock("../../../platform/bridge/direct-design", () => ({
  cloudDesignTarget: (folder: string) => ({ key: folder, repositories: vm.repositories }),
  cloudDesignAgentDirectory: (_workspace: string, repository: string, directory: string) => `folder of ${repository}/${directory}`,
  directDesignLive: vm.live, directDesignBoard: vm.board, directDesignLayers: vm.layers, directDesignCatalog: vm.catalog, directDesignPreview: vm.preview, directDesignPicture: vm.preview,
}));

const scene = { directories: [{ directory: "Design", directoryId: "design_one", revision: "a".repeat(64), pages: [
  { id: "home", title: "Home", frames: [{ id: "one", title: "First", width: 800, height: 600 }] },
] }] };
let container: HTMLDivElement, root: Root;
const render = (folder = firstWorkspace, owner = folder) => act(async () => {
  root.render(React.createElement(TooltipProvider, null, React.createElement(DesignWorkbenchSurface, {
    workspace: { id: folder, path: folder } as Workspace, folder, active: vm.active, cloudPreviewKey: owner,
  })));
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vm.active = true;
  vm.repositories = ["org/app"];
  resetGitRefreshKeysForTests();
  vm.layers.mockReset();
  vm.catalog.mockReset().mockResolvedValue(scene);
  vm.preview.mockReset().mockResolvedValue({ png: "first" });
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("only mounts pixels, zooms without VM work and retains the confirmed exact frame across refresh", async () => {
  await render();
  expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,first");
  expect(container.querySelector("iframe")).toBeNull();
  expect(vm.preview.mock.calls[0]![1]).toMatchObject({ repository: "org/app", directoryId: "design_one", frameId: "one" });
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Actual size"]')!.click());
  expect(vm.preview).toHaveBeenCalledTimes(1);
  vm.preview.mockImplementationOnce(() => new Promise(() => {}));
  await agentFinished();
  expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
  expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,first");
  expect(vm.preview.mock.calls.at(-1)![3]).toEqual({ png: "first" });
  const signal = vm.preview.mock.calls.at(-1)![2] as AbortSignal;
  vm.active = false;
  await render();
  expect(signal.aborted).toBe(true);
  await agentFinished();
  expect(vm.preview).toHaveBeenCalledTimes(2);
  expect(vm.catalog).toHaveBeenCalledTimes(2);
});

it("never displays a late image from a previous workspace and shows recoverable errors", async () => {
  let finish!: (result: { png: string }) => void;
  vm.preview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render();
  expect(container.querySelector("img")).toBeNull();
  vm.preview.mockRejectedValueOnce(new Error("private VM error"));
  await render("cloud://owner/second");
  await act(async () => finish({ png: "stale" }));
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/render this frame/);
  expect(container.textContent).not.toContain("private");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Refresh preview"]')!.click());
  expect(container.querySelector("img")?.getAttribute("alt")).toBe("First");
});

it("bounds a thousand-frame picker and revalidates a return using only its own revision", async () => {
  const frames = Array.from({ length: 1000 }, (_, n) => ({ id: "item" + n, title: "Screen " + n, width: 800, height: 600 }));
  vm.catalog.mockResolvedValue({ directories: [{ ...scene.directories[0], pages: [{ id: "home", title: "Home", frames }] }] });
  vm.preview.mockImplementation(async (_root, params) => ({ png: "png" + params.frameId, revision: params.frameId }));
  await render();
  async function choose(title: string) {
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Frame"]')!.click());
    const search = document.querySelector<HTMLInputElement>('input[role="combobox"]');
    expect(search).toBeTruthy();
    expect(document.querySelectorAll('[role="option"]').length).toBeLessThan(40);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, title);
      search!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      search!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(container.querySelector("img")?.alt).toBe(title);
  }
  await choose("Screen 999");
  expect(vm.preview.mock.calls.at(-1)![3]).toBeUndefined();
  await choose("Screen 0");
  expect(vm.preview.mock.calls.at(-1)![3]).toEqual({ png: "pngitem0", revision: "item0" });
  await render("cloud://owner/second");
  expect(vm.preview.mock.calls.at(-1)![3]).toBeUndefined();
});

it("runs one canvas read on activation, retires hidden pixels and ignores catalog object churn", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(600);
  const placed = { ...scene.directories[0]!.pages[0]!.frames[0]!, placement: { x: 1, y: 2, z: 0 } };
  vm.catalog.mockImplementation(async () => ({ directories: [{ ...scene.directories[0], pages: [
    { id: "home", title: "Home", frames: [placed] },
  ] }] }));
  vm.preview.mockImplementation((_folder, _target, signal: AbortSignal) =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  await render();
  const canvas = container.querySelector("canvas")!;
  expect(canvas.width).toBe(800);
  expect(container.querySelector("img")).toBeNull();
  expect(vm.preview).toHaveBeenCalledTimes(1);
  expect(vm.preview.mock.calls[0]![1]).toMatchObject({ frameId: "one", maxDimension: 1280 });
  vm.active = false;
  await render();
  expect(canvas.width).toBe(0);
  expect(vm.preview.mock.calls[0]![2].aborted).toBe(true);
  vm.active = true;
  await render();
  expect(vm.preview).toHaveBeenCalledTimes(2);
  await agentFinished();
  expect(vm.preview).toHaveBeenCalledTimes(3);
  expect(vm.preview.mock.calls[1]![2].aborted).toBe(true);
});

it("coalesces wheel input, keeps drag and idle free of requests and cancels work on teardown", async () => {
  vi.useFakeTimers();
  const canvas = document.createElement("canvas");
  const paint = vi.fn();
  Object.defineProperties(canvas, {
    clientWidth: { value: 500 }, clientHeight: { value: 300 },
    getContext: { value: () => ({ setTransform: paint, clearRect() {}, fillRect() {}, strokeRect() {}, fillText() {} }) },
    setPointerCapture: { value: vi.fn() }, hasPointerCapture: { value: () => false },
  });
  const state: SceneView = { selection: [], tool: "hand", camera: { zoom: 1, panX: 0, panY: 0 } };
  const scene = new DesignScene([{ file: "one", title: "Frame", x: 0, y: 0, z: 0, width: 500, height: 300 }]);
  const read = vi.fn().mockImplementation((_item, signal: AbortSignal) =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const driver = attachDesignScene(canvas, scene, state, read, vi.fn());
  try {
    for (let n = 0; n < 50; n++) canvas.dispatchEvent(new WheelEvent("wheel", { deltaX: 1 }));
    expect(state.camera?.panX).toBe(-50);
    expect(read.mock.calls[0]![1].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(paint).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(read).toHaveBeenCalledTimes(2);
    const pointer = (type: string, clientX: number) =>
      canvas.dispatchEvent(new MouseEvent(type, { clientX, clientY: 30 }));
    pointer("pointerdown", 100);
    const layout = vi.spyOn(canvas, "getBoundingClientRect");
    for (let x = 101; x <= 180; x++) pointer("pointermove", x);
    expect(layout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(state.camera?.panX).toBe(30);
    expect(read).toHaveBeenCalledTimes(2);
    pointer("pointerup", 180);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    driver.dispose();
    vi.useRealTimers();
  }
  expect(read.mock.calls.at(-1)![1].aborted).toBe(true);
  expect(canvas.width).toBe(0);
});

it("slides a fully painted dense overview during pan and redraws at rest", async () => {
  vi.useFakeTimers();
  const canvas = document.createElement("canvas");
  const clear = vi.fn();
  Object.defineProperties(canvas, {
    clientWidth: { value: 500 }, clientHeight: { value: 300 },
    getContext: { value: () => ({ setTransform() {}, clearRect: clear, fillRect() {}, strokeRect() {}, fillText() {} }) },
  });
  const scene = new DesignScene(Array.from({ length: 1000 }, (_, i) => ({
    file: String(i), title: String(i), x: 40 + (i % 40) * 10, y: 30 + Math.floor(i / 40) * 10,
    z: i, width: 9, height: 9,
  })));
  const read = vi.fn().mockImplementation((_item, signal: AbortSignal) =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const state: SceneView = { selection: [], tool: "select", camera: { zoom: 1, panX: 0, panY: 0 } };
  const driver = attachDesignScene(canvas, scene, state, read, vi.fn());
  try {
    await vi.advanceTimersByTimeAsync(20);
    expect(clear).toHaveBeenCalledOnce();
    for (let i = 0; i < 20; i++) {
      canvas.dispatchEvent(new WheelEvent("wheel", { deltaX: 3, deltaY: -2 }));
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(clear).toHaveBeenCalledOnce();
    expect(canvas.style.objectPosition).toBe("-60px 40px");
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(200);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(canvas.style.objectPosition).toBe("");
    expect(state.camera).toEqual({ zoom: 1, panX: -60, panY: 40 });
    // Some frames are now clipped. Sliding these pixels back would leave holes.
    canvas.dispatchEvent(new WheelEvent("wheel", { deltaX: -50 }));
    await vi.advanceTimersByTimeAsync(20);
    expect(clear).toHaveBeenCalledTimes(3);
  } finally {
    driver.dispose();
    vi.useRealTimers();
  }
});

it("shows one cold frame while geometry is unknown and never covers a confirmed preview on refresh", async () => {
  let ready!: (value: typeof scene) => void;
  vm.catalog.mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
  await render();
  expect(container.querySelectorAll("[data-design-opening-frame]")).toHaveLength(1);
  expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
  await act(async () => ready(scene));
  expect(container.querySelector("[data-design-opening-frame]")).toBeNull();
  vm.catalog.mockImplementationOnce(() => new Promise(() => {}));
  await agentFinished();
  expect(container.querySelector("[data-design-opening-frame]")).toBeNull();
});

it("aborts cold work on document hide and only resumes when the window is visible", async () => {
  let visibility: DocumentVisibilityState = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vm.catalog.mockImplementation(() => new Promise(() => {}));
  await render();
  const signal = vm.catalog.mock.calls[0]![2] as AbortSignal;
  visibility = "hidden";
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(signal.aborted).toBe(true);
  expect(container.querySelector("[data-design-opening-frame]")).toBeNull();
  visibility = "visible";
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(vm.catalog).toHaveBeenCalledTimes(2);
});

it("paints the opening frame that anchors a dense page before its neighbours", () => {
  const canvas = document.createElement("canvas");
  Object.defineProperties(canvas, {
    clientWidth: { value: 772 }, clientHeight: { value: 874 }, getContext: { value: () => null },
  });
  const scene = new DesignScene(Array.from({length: 1000}, (_, n) => ({
    file: String(n), title: String(n), x: n % 32 * 1540, y: Math.floor(n / 32) * 1420, z: n, width: 1440, height: 1320,
  })));
  const read = vi.fn().mockImplementation(() => new Promise(() => {}));
  const sheet = vi.fn().mockImplementation(() => new Promise(() => {}));
  const driver = attachDesignScene(canvas, scene, { selection: [], tool: "select" }, read, vi.fn(), sheet);
  try {
    expect(sheet.mock.calls[0]![0][0].frameId).toBe("0");
    expect(sheet.mock.calls[0]![0]).toHaveLength(6);
    expect(sheet.mock.calls[0]![1]).toBe(128);
  }
  finally { driver.dispose(); }
});

it("shares the six second opening limit across catalog and frame work without cancelling either", async () => {
  vi.useFakeTimers();
  let ready!: (value: typeof scene) => void;
  vm.catalog.mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
  vm.preview.mockImplementationOnce(() => new Promise(() => {}));
  try {
    await render();
    await act(() => vi.advanceTimersByTimeAsync(4000));
    await act(async () => ready(scene));
    await act(() => vi.advanceTimersByTimeAsync(1999));
    expect(container.querySelector("[data-design-opening-frame]")).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(container.querySelector("[data-design-opening-frame]")).toBeNull();
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
    expect(vm.preview.mock.calls[0]![2].aborted).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("finishes an in-flight catalog and folds a burst of agent events into one trailing check", async () => {
  let finish!: (value: typeof scene) => void;
  vm.catalog.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render();
  const initial = vm.catalog.mock.calls[0]![2] as AbortSignal;
  await agentFinished("/unrelated/local");
  await agentFinished(firstWorkspace.slice(0, -1) + "5");
  expect(vm.catalog).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 5; i++) {
    await agentFinished();
  }
  expect(initial.aborted).toBe(false);
  expect(vm.catalog).toHaveBeenCalledTimes(1);
  await act(async () => finish(scene));
  expect(vm.catalog).toHaveBeenCalledTimes(2);
  expect(container.querySelector("img")?.alt).toBe("First");
  await agentFinished("/unrelated/local");
  await agentFinished(firstWorkspace.slice(0, -1) + "5");
  expect(vm.catalog).toHaveBeenCalledTimes(2);
  expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("false");
});

it("preserves camera and selection across agent layout changes and drops removed IDs", async () => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(600);
  const dir = scene.directories[0]!, page = dir.pages[0]!;
  const placed = { ...page.frames[0]!, placement: { x: 1, y: 2, z: 0 } };
  const catalog = (rev: string, id: string) => ({ directories: [{ ...dir, revision: rev.repeat(64), pages: [
    { ...page, frames: [{ ...placed, id, title: rev, placement: { ...placed.placement, x: rev === "a" ? 1 : 20 } }] },
  ] }] });
  vm.catalog.mockResolvedValue(catalog("a", "one"));
  vm.preview.mockImplementation(() => new Promise(() => {}));
  await render();
  const canvas = container.querySelector("canvas")!;
  Object.assign(canvas, { setPointerCapture() {}, hasPointerCapture: () => false });
  for (const type of ["pointerdown", "pointerup"]) {
    act(() => { canvas.dispatchEvent(new MouseEvent(type, { clientX: 400, clientY: 300 })); });
  }
  const button = (label: string) => container.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!;
  expect(container.querySelector("[data-design-page-trigger]")?.textContent).toBe("Home");
  expect(button("Hand tool").getAttribute("aria-keyshortcuts")).toBe("H");
  act(() => button("Toggle properties panel").click());
  const panel = () => container.querySelector("[data-design-floating-panel]");
  expect(panel()?.textContent).toContain("800");
  act(() => { canvas.dispatchEvent(new KeyboardEvent("keydown", { code: "Equal" })); });
  const zoom = () => container.textContent!.match(/\d+%/)?.[0];
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(zoom()).toBe("101%");
  for (const [rev, id] of [["b", "one"], ["c", "two"]] as const) {
    const reads = vm.preview.mock.calls.length;
    vm.catalog.mockResolvedValue(catalog(rev, id));
    await agentFinished();
    expect(container.querySelector("canvas")).toBe(canvas);
    expect(zoom()).toBe("101%");
    expect(vm.preview).toHaveBeenCalledTimes(reads + 1);
    expect(vm.preview.mock.calls.at(-1)![1]).toMatchObject({ frameId: id, revision: rev.repeat(64) });
    expect(button("Frame").textContent).toBe(id === "one" ? "b" : "Find frame");
  }
  expect(panel()?.textContent).not.toContain("800");
});

it("shares the Local inspector shortcuts and limits Cloud layers to available frame data", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const dir = scene.directories[0]!, page = dir.pages[0]!;
  const frames = Array.from({ length: 1_000 }, (_, i) => ({
    ...page.frames[0]!, id: "frame" + i, title: "Frame " + i, placement: { x: i * 900, y: 0, z: i },
  }));
  vm.catalog.mockResolvedValue({ directories: [{ ...dir, pages: [{ ...page, frames }] }] });
  const toggle = () => act(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", metaKey: true, bubbles: true }));
  });
  await render();
  const outside = document.createElement("input");
  container.appendChild(outside);
  outside.focus();
  toggle();
  expect(container.querySelector("aside")).toBeNull();
  outside.remove();
  toggle();
  const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  expect([...tabs].map(node => node.textContent)).toEqual(["Design", "Layers"]);
  act(() => { tabs[1]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  expect(container.querySelector('[data-design-panel-view="layers"]')).toBeTruthy();
  expect(container.querySelector('[role="combobox"]')).toBeTruthy();
  expect(container.querySelectorAll('[role="option"]').length).toBeLessThan(40);
  expect(vm.catalog).toHaveBeenCalledTimes(1);
  expect(vm.preview).not.toHaveBeenCalled();
  vm.active = false;
  await render();
  toggle();
  expect(container.querySelector("aside")).toBeNull();
  vm.active = true;
  await render();
  expect(container.querySelector("aside")).toBeTruthy();
});

it("keeps Layers keyboard navigation aligned with selection changes on the canvas", async () => {
  const items = [{ id: "a", title: "First" }, { id: "b", title: "Second" }];
  const onChange = vi.fn();
  for (const value of ["a", "b"]) {
    await act(async () => root.render(React.createElement(DesignFrameList, { items, value, onChange, embedded: true })));
  }
  const search = container.querySelector("input")!;
  act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(onChange).toHaveBeenCalledWith("b");
});

it("uses the same native wheel ownership as Local and reads zoom bounds once per gesture", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("__ZEROS_NATIVE__", { asyncCanvasWheel: true });
  const canvas = document.createElement("canvas");
  const bounds = vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 20, 800, 600));
  Object.defineProperties(canvas, {
    clientWidth: { value: 800 }, clientHeight: { value: 600 }, getContext: { value: () => null },
  });
  const state: SceneView = { selection: [], tool: "select", camera: { zoom: 1, panX: 0, panY: 0 } };
  const driver = attachDesignScene(canvas, new DesignScene([]), state, vi.fn(), vi.fn());
  const wheel = (zoom: boolean) => {
    const event = new WheelEvent("wheel", { cancelable: true, ctrlKey: zoom, clientX: 412, clientY: 320, deltaY: -1 });
    canvas.dispatchEvent(event);
    return event.defaultPrevented;
  };
  try {
    expect(wheel(false)).toBe(true);
    expect(wheel(false)).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    bounds.mockClear();
    for (let i = 0; i < 50; i++) expect(wheel(true)).toBe(false);
    expect(bounds).toHaveBeenCalledTimes(1);
    expect(state.camera!.zoom).toBeGreaterThan(1);
    expect(state.camera!.panX + state.camera!.zoom * 400).toBeCloseTo(400);
    await vi.advanceTimersByTimeAsync(200);
    expect(wheel(false)).toBe(true);
  } finally {
    driver.dispose();
  }
  expect(wheel(false)).toBe(false);
});

it("uses the workspace controls and restores canvas focus when hiding a focused panel", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const dir = scene.directories[0]!, page = dir.pages[0]!;
  vm.catalog.mockResolvedValue({ directories: [{ ...dir, pages: [{ ...page, frames: [
    { ...page.frames[0]!, placement: { x: 1, y: 2, z: 0 } },
  ] }] }] });
  await render();
  expect(container.querySelector("[data-design-workspace-surface]")?.getAttribute("data-design-workspace-id")).toBe(firstWorkspace);
  expect(container.querySelector('[data-design-directory-header][aria-label="Design directory"]')).toBeTruthy();
  const toggle = () => act(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", ctrlKey: true, bubbles: true }));
  });
  toggle();
  const tab = container.querySelector<HTMLElement>('[role="tab"]')!;
  act(() => tab.focus());
  toggle();
  expect(document.activeElement).toBe(container.querySelector("[data-design-canvas-viewport]"));
  expect(container.querySelector('[aria-label="Text tool"]')).toBeNull();
});

it("retires a pending Cloud reader when the workbench loses its exact owner", async () => {
  vm.catalog.mockImplementation(() => new Promise(() => {}));
  await render();
  const signal = vm.catalog.mock.calls[0]![2] as AbortSignal;
  await render(firstWorkspace, "previous-boot");
  expect(signal.aborted).toBe(true);
  expect(container.querySelector("section")).toBeNull();
  expect(vm.catalog).toHaveBeenCalledTimes(1);
});

it("keeps the same reader across equivalent workbench snapshots", async () => {
  vm.catalog.mockImplementation(() => new Promise(() => {}));
  await render();
  await render();
  expect(vm.catalog).toHaveBeenCalledTimes(1);
  expect(vm.catalog.mock.calls[0]![2].aborted).toBe(false);
});

it("uses the shared directory picker with the current repository's catalog", async () => {
  const first = scene.directories[0]!;
  vm.catalog.mockResolvedValue({ directories: [first, { ...first, directory: "Other", directoryId: "design_two" }] });
  await render();
  const trigger = container.querySelector<HTMLElement>("[data-design-directory-trigger]")!;
  expect(trigger?.textContent).toBe("Design");
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  const other = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Other");
  expect(other).toBeTruthy();
  await act(async () => other!.click());
  expect(trigger.textContent).toBe("Other");
  expect(vm.catalog).toHaveBeenCalledTimes(1);
  expect(vm.preview.mock.calls.at(-1)![1]).toMatchObject({ directoryId: "design_two" });
});

it("uses Local tool keys on alternate layouts and exits Hand before clearing selection", () => {
  const canvas = document.createElement("canvas");
  vi.spyOn(canvas, "getContext").mockReturnValue(null);
  const state: SceneView = { selection: ["one"], tool: "select" };
  const driver = attachDesignScene(canvas, new DesignScene([]), state, vi.fn(), vi.fn());
  const key = (key: string, code: string, shiftKey = false) => {
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key, code, shiftKey }));
  };
  try {
    key("H", "KeyH", true);
    expect(state.tool).toBe("select");
    key("h", "KeyD");
    expect(state.tool).toBe("hand");
    key("Escape", "Escape");
    expect(state.tool).toBe("select");
    expect(state.selection).toEqual(["one"]);
    key("Escape", "Escape");
    expect(state.selection).toEqual([]);
  } finally {
    driver.dispose();
  }
});

const layerDoc = { revision: "b".repeat(64), layers: [
  { id: "root", tag: "main", depth: 0, title: "Container", styles: {} },
  { id: "heading", tag: "h1", depth: 1, title: "Title", text: "Original", styles: { color: "transparent" } },
] };

async function selectPlacedFrame(editable = true, two = false, board = false, twoPages = false, editing = false) {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(600);
  const dir = scene.directories[0]!, page = dir.pages[0]!;
  vm.catalog.mockResolvedValue({ ...(editing ? { editing: true } : {}), ...(board ? { board: true } : {}), ...(editable ? { layers: true } : {}), directories: [{ ...dir, pages: [
    { ...page, frames: [{ ...page.frames[0]!, placement: { x: 0, y: 0, z: 0 } },
      ...(two ? [{ ...page.frames[0]!, id: "two", title: "Second", placement: { x: 900, y: 0, z: 0 } }] : [])] },
    ...(twoPages ? [{ id: "other", title: "Other", frames: [] }] : []),
  ] }] });
  vm.preview.mockImplementation(() => new Promise(() => {}));
  await render();
  const canvas = container.querySelector("canvas")!;
  Object.assign(canvas, { setPointerCapture() {}, hasPointerCapture: () => false });
  for (const type of ["pointerdown", "pointerup"]) {
    act(() => { canvas.dispatchEvent(new MouseEvent(type, { clientX: two ? 220 : 400, clientY: 300 })); });
  }
  expect(vm.layers).not.toHaveBeenCalled();
}

const control = (label: string) => container.querySelector<HTMLElement>('[aria-label="' + label + '"]')!;
const changeField = (input: HTMLElement, value: string) => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

async function editHeading() {
  vm.layers.mockResolvedValueOnce(layerDoc);
  await selectPlacedFrame();
  await act(async () => control("Edit frame").click());
  const search = control("Search layers");
  act(() => changeField(search, "Title"));
  act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect((control("Text content") as HTMLTextAreaElement).value).toBe("Original");
  act(() => changeField(control("Text content"), "Updated"));
  act(() => changeField(control("Text color"), "currentcolor"));
  expect(vm.layers).toHaveBeenCalledTimes(1);
  expect(control("Choose Design directory")?.closest("[inert]")).toBeTruthy();
  expect(control("Frame")?.closest("[inert]")).toBeTruthy();
}

it("loads one active frame and saves a checked text and style change in one direct edit", async () => {
  await editHeading();
  vm.layers.mockResolvedValueOnce({ ...layerDoc, revision: "c".repeat(64),
    layers: [layerDoc.layers[0], { ...layerDoc.layers[1], text: "Updated", styles: { color: "currentcolor" } }] });
  await act(async () => control("Save changes").click());
  expect(vm.layers).toHaveBeenCalledTimes(2);
  const [folder, target, signal, edit] = vm.layers.mock.calls[1]!;
  expect(folder).toBe(firstWorkspace);
  expect(signal.aborted).toBe(false);
  expect(target).toMatchObject({ frameId: "one", repository: "org/app", directoryId: "design_one", revision: "a".repeat(64) });
  expect(edit).toEqual({ expectedRevision: layerDoc.revision, nodeId: "heading",
    patch: { text: "Updated", styles: { color: "currentcolor" } } });
  expect(vm.catalog).toHaveBeenCalledTimes(2);
});

it("holds a conflicted edit for recovery and never retries it after an agent update", async () => {
  await editHeading();
  vm.layers.mockRejectedValueOnce(Object.assign(new Error("private"), { code: "conflict" }));
  await act(async () => control("Save changes").click());
  await agentFinished();
  expect((control("Text content") as HTMLTextAreaElement).value).toBe("Updated");
  expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect((control("Text content") as HTMLTextAreaElement).readOnly).toBe(true);
  expect((control("Text content") as HTMLTextAreaElement).disabled).toBe(false);
  expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/changed/i);
  expect(container.textContent).not.toContain("private");
  expect(vm.layers).toHaveBeenCalledTimes(2);
  vm.layers.mockResolvedValueOnce(layerDoc);
  await act(async () => control("Reload frame").click());
  expect(vm.layers.mock.calls.at(-1)?.[3]).toBeUndefined();
});

it("keeps older workers read-only", async () => {
  await selectPlacedFrame(false);
  expect(control("Edit frame")).toBeNull();
});

it("aborts an editor read when the authorized owner changes", async () => {
  await selectPlacedFrame();
  vm.layers.mockImplementation(() => new Promise(() => {}));
  await act(async () => control("Edit frame").click());
  await render(firstWorkspace, "another-boot");
  expect(vm.layers.mock.calls[0]![2].aborted).toBe(true);
  expect(container.textContent).not.toContain("Original");
});

it("keeps unsaved text when a window is hidden and blocks re-targeting through the canvas", async () => {
  await editHeading();
  const canvas = container.querySelector("canvas")!;
  act(() => { canvas.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape" })); });
  expect((control("Text content") as HTMLTextAreaElement).value).toBe("Updated");
  vm.active = false;
  await render();
  expect(control("Text content")).toBeNull();
  vm.active = true;
  await render();
  expect((control("Text content") as HTMLTextAreaElement).value).toBe("Updated");
  expect(vm.layers).toHaveBeenCalledTimes(1);
});

it("never retries an interrupted save and preserves the draft for an explicit reload", async () => {
  await editHeading();
  vm.layers.mockImplementationOnce(() => new Promise(() => {}));
  await act(async () => control("Save changes").click());
  const signal = vm.layers.mock.calls[1]![2] as AbortSignal;
  vm.active = false;
  await render();
  expect(signal.aborted).toBe(true);
  vm.active = true;
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/unconfirmed/i);
  expect((control("Text content") as HTMLTextAreaElement).value).toBe("Updated");
  expect(vm.layers).toHaveBeenCalledTimes(2);
});

it("collapses and searches the selected frame's nested layers without a host call", async () => {
  vm.layers.mockResolvedValueOnce(layerDoc);
  await selectPlacedFrame();
  await act(async () => control("Edit frame").click());
  const search = control("Search layers");
  const key = (key: string) => act(() => {
    search.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  key("ArrowLeft");
  key("End");
  key("Enter");
  expect(control("Text content")).toBeNull();
  expect(container.textContent).toContain("Container");
  expect(vm.layers).toHaveBeenCalledOnce();
});

it("prevents invalid inline color declarations from reaching the VM", async () => {
  await editHeading();
  act(() => changeField(control("Text color"), "red; display:none"));
  expect((control("Save changes") as HTMLButtonElement).disabled).toBe(true);
  expect(vm.layers).toHaveBeenCalledOnce();
});

it("fits the active frame for editing and restores the previous camera when done", async () => {
  vm.layers.mockResolvedValueOnce(layerDoc);
  await selectPlacedFrame();
  const zoom = () => container.querySelector('[aria-label^="Canvas zoom"]')!.textContent;
  const start = zoom();
  await act(async () => control("Edit frame").click());
  expect(zoom()).not.toBe(start);
  await act(async () => control("Finish editing").click());
  expect(zoom()).toBe(start);
});

it("uses the inspector save shortcut once and scopes it to the current draft", async () => {
  await editHeading();
  vm.layers.mockResolvedValueOnce(layerDoc);
  const event = new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true });
  await act(async () => {
    control("Text content").dispatchEvent(event);
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
  expect(event.defaultPrevented).toBe(true);
  expect(vm.layers).toHaveBeenCalledTimes(2);
});

it("selects and drags a measured nested layer without sending pointer events, then undoes and redoes a save", async () => {
  const box = { x: 0, y: 0, width: 2048, height: 2048, order: 0, offset: { x: 2, y: 3 }, computed: { "font-size": "22px" } };
  const doc = { ...layerDoc, layers: layerDoc.layers.map(layer => ({ ...layer, box })) };
  vm.layers.mockResolvedValueOnce(doc);
  await selectPlacedFrame();
  await act(async () => control("Edit frame").click());
  const canvas = container.querySelector("canvas")!;
  function pointer(type: string, clientX: number) {
    act(() => { canvas.dispatchEvent(new MouseEvent(type, { clientX, clientY: 300 })); });
  }
  pointer("pointerdown", 400);
  pointer("pointermove", 423);
  pointer("pointerup", 423);
  expect((control("Text content") as HTMLTextAreaElement).value).toBe("Original");
  expect(container.textContent).toContain("22px");
  expect(vm.layers).toHaveBeenCalledOnce();
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  vm.layers.mockResolvedValueOnce({ ...doc, revision: "c".repeat(64), restore: first });
  await act(async () => control("Save changes").click());
  expect(vm.layers.mock.calls[1]?.[3]).toMatchObject({ nodeId: "heading", patch: { move: { x: expect.any(Number), y: 3 } } });
  vm.layers.mockResolvedValueOnce({ ...doc, restore: second });
  await act(async () => control("Undo edit").click());
  expect(vm.layers.mock.calls[2]?.[3]).toMatchObject({ expectedRevision: "c".repeat(64), patch: { restore: first } });
  vm.layers.mockResolvedValueOnce({ ...doc, restore: crypto.randomUUID() });
  await act(async () => control("Redo edit").click());
  expect(vm.layers.mock.calls[3]?.[3]).toMatchObject({ expectedRevision: doc.revision, patch: { restore: second } });
});

const measured = {
  ...layerDoc, styleTable: [
    { display: "flex", position: "relative", paddingTop: "20px", paddingBottom: "20px",
      paddingLeft: "20px", paddingRight: "20px", flexDirection: "column", boxSizing: "border-box" },
    { display: "block", fontSize: "24px", color: "currentcolor", position: "static" },
  ],
  layers: layerDoc.layers.map((layer, i) => ({ ...layer, box: {
    x: 20 * i, y: 20 * i, width: i ? 160 : 800, height: i ? 42 : 600,
    order: 0, computed: {}, styleIndex: i, offset: { x: 0, y: 0 },
  } })),
};

async function openMeasuredFrame() {
  vm.layers.mockResolvedValueOnce(measured);
  await selectPlacedFrame();
  await act(async () => control("Edit frame").click());
  const canvas = container.querySelector("canvas")!;
  for (const type of ["pointerdown", "pointerup"]) {
    act(() => { canvas.dispatchEvent(new MouseEvent(type, { clientX: 400, clientY: 300 })); });
  }
  return canvas;
}

it("uses the original style editor and inline spacing tools on measured layers", async () => {
  await openMeasuredFrame();
  expect(container.querySelector("[data-design-layout-section]")).toBeTruthy();
  expect(container.textContent).toContain("Appearance");
  expect(container.textContent).not.toContain("Inline styles");
  const padding = container.querySelector<HTMLElement>('[data-design-inline-spacing="padding-left"]')!;
  expect(padding).toBeTruthy();
  act(() => { padding.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
  expect(vm.layers).toHaveBeenCalledOnce();
  vm.layers.mockResolvedValueOnce(measured);
  await act(async () => control("Save changes").click());
  expect(vm.layers.mock.calls[1]?.[3].patch.updates[0]).toMatchObject({
    nodeId: "root", styles: { "padding-left": "21px" },
  });
});

it("copies a nested layer using a private clipboard token and pastes into the selected container", async () => {
  const canvas = await openMeasuredFrame();
  const choose = async (term: string) => {
    const tab = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(item => item.textContent === "Layers")!;
    await act(async () => { tab.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true })); tab.click(); });
    const search = control("Search layers");
    act(() => { search.focus(); changeField(search, term); });
    act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(document.activeElement === canvas).toBe(true);
  };
  const data = new Map<string, string>();
  const dispatch = async (type: string) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: (k: string) => data.get(k), setData: (k: string, v: string) => data.set(k, v) } });
    await act(async () => { document.activeElement!.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  await choose("Title");
  const copyPath = vi.fn();
  const deferred: (() => void)[] = [];
  const fallback = (event: KeyboardEvent) => handleCopyPathKey(event, {
    active: true, editable: false, textSelected: false, defer: work => deferred.push(work), copy: copyPath,
  });
  window.addEventListener("keydown", fallback);
  try {
    const chord = new KeyboardEvent("keydown", { key: "c", code: "KeyC", metaKey: true, bubbles: true, cancelable: true });
    canvas.dispatchEvent(chord);
    expect(chord.defaultPrevented).toBe(false); // Native copy must still fire.
    deferred.forEach(work => work());
    expect(copyPath).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", fallback);
  }
  expect(await dispatch("copy")).toBe(true);
  expect(data.get("text/plain")).toMatch(/^Zeros Design selection: /);
  expect(JSON.stringify([...data])).not.toContain("Original");
  await choose("Container");
  vm.layers.mockResolvedValueOnce(measured);
  expect(await dispatch("paste")).toBe(true);
  expect(vm.layers.mock.calls[1]?.[3]).toMatchObject({ nodeId: "heading", expectedRevision: measured.revision,
    patch: { transfer: { parentId: "root", duplicate: expect.stringMatching(/^copy-/) } } });
});

it("pauses for unmerged VM files and keeps the current draft through conflict resolution", async () => {
  await editHeading();
  vm.catalog.mockResolvedValueOnce({ directories: [], conflicts: ["Design/page/home.html"] });
  await agentFinished();
  expect(container.querySelector("[data-design-conflict-pause]")).toBeTruthy();
  expect(control("Text content")).toBeNull();
  expect(control("Open Design/page/home.html in Changes")).toBeTruthy();
  await agentFinished();
  expect(container.querySelector("[data-design-conflict-pause]")).toBeNull();
  expect((control("Text content") as HTMLTextAreaElement).value).toBe("Updated");
  expect(vm.layers).toHaveBeenCalledOnce();
});

it("uses the shared selection header and Code tab on a measured layer", async () => {
  await openMeasuredFrame();
  expect(container.querySelector("[data-design-inspector-title]")?.textContent).toBe("Container");
  const code = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(item => item.textContent === "Code")!;
  expect(code).toBeTruthy();
  await act(async () => { code.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); code.click(); });
  expect(container.querySelector("[data-design-base-css-context]")?.textContent).toContain("Base CSS");
  expect(vm.layers).toHaveBeenCalledOnce();
});

it("nests a layer on drop using measured canvas coordinates and leaves the decision local while moving", async () => {
  const { measuredDesignDrop } = await import("../design-canvas-editing");
  const doc = { ...measured, styleTable: [{ display: "block", position: "relative" }, { display: "block", position: "absolute" }],
    layers: [
      measured.layers[0]!,
      { ...measured.layers[1]!, box: { ...measured.layers[1]!.box, x: 10, y: 10, width: 80, height: 30 } },
      { ...measured.layers[0]!, id: "destination", depth: 1, tag: "section",
        box: { ...measured.layers[0]!.box, x: 300, y: 50, width: 260, height: 260 } },
    ] };
  const resolve = measuredDesignDrop(doc, "heading", 1);
  expect(resolve?.({ x: 362, y: 118 }, { x: 350, y: 100 })).toMatchObject({
    parentId: "destination", styles: { left: "50px", top: "50px" },
  });
  expect(resolve?.({ x: 48, y: 27 }, { x: 25, y: 16 })).toBeNull();
  expect(vm.layers).not.toHaveBeenCalled();
});

it("uses the existing resize handles and cancels without a write on lost input", async () => {
  await openMeasuredFrame();
  const handle = container.querySelector<HTMLElement>('[data-design-resize-handle="se"]')!;
  expect(handle).toBeTruthy();
  const point = (type: string, x: number) => act(() => {
    const event = new MouseEvent(type, { clientX: x, clientY: x, bubbles: true, cancelable: true });
    (type === "pointerdown" ? handle : window).dispatchEvent(event);
  });
  point("pointerdown", 20);
  point("pointermove", 52);
  point("pointercancel", 52);
  expect((control("Save changes") as HTMLButtonElement).disabled).toBe(true);
  point("pointerdown", 20);
  point("pointermove", 47);
  point("pointerup", 47);
  expect(vm.layers).toHaveBeenCalledOnce();
  vm.layers.mockResolvedValueOnce(measured);
  await act(async () => control("Save changes").click());
  const styles = vm.layers.mock.calls[1]?.[3].patch.updates[0].styles;
  expect(parseFloat(styles.width)).toBeGreaterThan(800);
  expect(parseFloat(styles.height)).toBeGreaterThan(600);
});

it("keeps a copied token out of a replacement editor and ignores a stale delayed paste", async () => {
  const canvas = await openMeasuredFrame();
  const data = new Map<string, string>();
  const send = async (type: string) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: (k: string) => data.get(k), setData: (k: string, v: string) => data.set(k, v) } });
    await act(async () => { canvas.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  await act(async () => { const tab = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(item => item.textContent === "Layers")!;
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); tab.click(); });
  const search = control("Search layers");
  act(() => changeField(search, "Title"));
  act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(await send("copy")).toBe(true);
  await act(async () => control("Finish editing").click());
  vm.layers.mockResolvedValueOnce(measured);
  await act(async () => control("Edit frame").click());
  for (const type of ["pointerdown", "pointerup"]) {
    act(() => { canvas.dispatchEvent(new MouseEvent(type, { clientX: 400, clientY: 300 })); });
  }
  expect(await send("paste")).toBe(false);
  expect(vm.layers).toHaveBeenCalledTimes(2);
});

it("lets a plain drag start over the padding band while keeping Option-click for spacing", async () => {
  const canvas = await openMeasuredFrame();
  const capture = vi.fn();
  canvas.setPointerCapture = capture;
  const band = container.querySelector<HTMLElement>("[data-design-padding-band]")!;
  act(() => { band.dispatchEvent(new MouseEvent("pointerdown", { clientX: 400, clientY: 300, button: 0, bubbles: true })); });
  expect(capture).toHaveBeenCalledOnce();
  act(() => { canvas.dispatchEvent(new MouseEvent("pointercancel", { bubbles: true })); });
  act(() => { band.dispatchEvent(new MouseEvent("pointerdown", { altKey: true, clientX: 400, clientY: 300, bubbles: true })); });
  expect(capture).toHaveBeenCalledOnce();
  expect(container.querySelector("[data-design-inline-spacing-input]")).toBeTruthy();
  expect(vm.layers).toHaveBeenCalledOnce();
});

it("combines measured style differences on demand and isolates drafts between layers", async () => {
  const { measuredDesignSelection } = await import("../design-canvas-editing");
  const doc = { ...measured, styleTable: [{ display: "flex", paddingLeft: "20px" }, { paddingLeft: "10px" }],
    layers: measured.layers.map(layer => ({ ...layer, box: { ...layer.box, styleBase: 0, styleIndex: 1 } })) };
  const result = measuredDesignSelection(doc, doc.layers[0]!, { updates: [{ nodeId: "root", styles: { "padding-left": "37px" } }] });
  expect(result?.details.styles).toEqual({ display: "flex", paddingLeft: "37px" });
  expect(result?.children[0]?.styles).toEqual({ display: "flex", paddingLeft: "10px" });
  expect(doc.styleTable[1]?.paddingLeft).toBe("10px");
});

const editableDoc = { ...measured, structure: true, layers: [...measured.layers,
  { ...measured.layers[1]!, id: "subtitle", title: "Caption", box: { ...measured.layers[1]!.box, y: 100 } }] };

async function pickEditableLayer(term: string, shiftKey = false) {
  if (!control("Search layers")) {
    const tab = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(item => item.textContent === "Layers")!;
    await act(async () => { tab.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true })); tab.click(); });
  }
  const search = control("Search layers");
  act(() => { search.focus(); changeField(search, term); });
  act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true })); });
}

it("draws with the existing frame, text and rectangle tools inside a measured frame", async () => {
  vm.layers.mockResolvedValueOnce(editableDoc);
  await selectPlacedFrame();
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Container");
  const canvas = container.querySelector("canvas")!;
  for (const name of ["Frame", "Text", "Rectangle"]) {
    const button = control(name + " tool");
    expect(button).toBeTruthy();
    act(() => button.click());
    expect(button.getAttribute("aria-pressed")).toBe("true");
    vm.layers.mockResolvedValueOnce({ ...editableDoc, restore: crypto.randomUUID() });
    const before = vm.layers.mock.calls.length;
    act(() => {
      canvas.dispatchEvent(new MouseEvent("pointerdown", { clientX: 380, clientY: 300 }));
      canvas.dispatchEvent(new MouseEvent("pointermove", { clientX: 420, clientY: 340 }));
    });
    expect(vm.layers.mock.calls).toHaveLength(before);
    await act(async () => { canvas.dispatchEvent(new MouseEvent("pointerup", { clientX: 420, clientY: 340 })); });
    if (name === "Text") {
      expect(vm.layers.mock.calls).toHaveLength(before);
      const editor = control("New canvas text");
      expect(editor).toBeTruthy();
      editor.innerText = "Daily <report>";
      act(() => { editor.dispatchEvent(new Event("input", { bubbles: true })); });
      await act(async () => { editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })); });
    }
    expect(vm.layers.mock.calls[before]?.[3]).toMatchObject({ nodeId: "root", patch: { structure: {
      kind: "insert", id: expect.stringMatching(new RegExp("^" + name.toLowerCase() + "-")),
      ...(name === "Text" ? { text: "Daily <report>" } : {}),
    } } });
  }
});

it("duplicates a Shift selection in one edit and retains its exact history across reopening", async () => {
  vm.layers.mockResolvedValueOnce(editableDoc);
  await selectPlacedFrame();
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Title");
  await pickEditableLayer("Caption", true);
  expect(container.textContent).toContain("2 selected");
  const after = { ...editableDoc, revision: "d".repeat(64), restore: crypto.randomUUID() };
  vm.layers.mockResolvedValueOnce(after);
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown",
    { key: "d", metaKey: true, bubbles: true, cancelable: true })); });
  expect(vm.layers.mock.calls[1]?.[3].patch.structure).toMatchObject({
    kind: "duplicate", items: [{ nodeId: "heading" }, { nodeId: "subtitle" }],
  });
  await act(async () => control("Finish editing").click());
  vm.layers.mockResolvedValueOnce({ ...after, restore: undefined });
  await act(async () => control("Edit frame").click());
  vm.layers.mockResolvedValueOnce({ ...editableDoc, restore: crypto.randomUUID() });
  await act(async () => control("Undo edit").click());
  expect(vm.layers.mock.calls[3]?.[3].patch).toEqual({ restore: after.restore });
  expect(control("Redo edit")).toBeTruthy();
  await act(async () => control("Finish editing").click());
  vm.layers.mockResolvedValueOnce({ ...editableDoc, revision: "e".repeat(64) });
  await act(async () => control("Edit frame").click());
  expect(control("Redo edit")).toBeNull();
});

it("uses the shared inspector to save every selected layer together and keeps their values mixed until edited", async () => {
  const doc = { ...editableDoc, styleTable: [...editableDoc.styleTable, { ...editableDoc.styleTable[1], opacity: "0.4" }],
    layers: editableDoc.layers.map(item => item.id === "subtitle" ? { ...item, box: { ...item.box, styleIndex: 2 } } : item) };
  vm.layers.mockResolvedValueOnce(doc);
  await selectPlacedFrame();
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Title");
  await pickEditableLayer("Caption", true);
  expect(control("Text content")).toBeNull();
  const opacity = control("Opacity") as HTMLInputElement;
  expect(opacity).toBeTruthy();
  expect(opacity.placeholder).toBe("Mixed");
  act(() => { opacity.focus(); changeField(opacity, "75"); });
  await act(async () => opacity.blur());
  expect(vm.layers).toHaveBeenCalledTimes(1);
  vm.layers.mockResolvedValueOnce({ ...doc, restore: crypto.randomUUID() });
  await act(async () => control("Save changes").click());
  expect(vm.layers.mock.calls[1]?.[3].patch.updates).toEqual(expect.arrayContaining([
    { nodeId: "heading", styles: { opacity: "0.75" } }, { nodeId: "subtitle", styles: { opacity: "0.75" } },
  ]));
  expect(container.textContent).toContain("2 selected");
});

it("pastes into another registered frame using only its source IDs and exact revision", async () => {
  vm.layers.mockResolvedValueOnce(editableDoc);
  await selectPlacedFrame(true, true);
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Title");
  const data = new Map<string, string>();
  const send = async (type: string) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: (k: string) => data.get(k), setData: (k: string, v: string) => data.set(k, v) } });
    await act(async () => { document.activeElement!.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  expect(await send("copy")).toBe(true);
  await act(async () => control("Finish editing").click());
  const canvas = container.querySelector("canvas")!;
  for (const type of ["pointerdown", "pointerup"])
    act(() => { canvas.dispatchEvent(new MouseEvent(type, { clientX: 580, clientY: 300 })); });
  const second = { ...editableDoc, revision: "f".repeat(64) };
  vm.layers.mockResolvedValueOnce(second);
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Container");
  vm.layers.mockResolvedValueOnce({ ...second, restore: crypto.randomUUID() });
  expect(await send("paste")).toBe(true);
  expect(vm.layers.mock.calls[2]?.[1]).toMatchObject({ frameId: "two" });
  expect(vm.layers.mock.calls[2]?.[3]).toEqual({ nodeId: "root", expectedRevision: second.revision, patch: {
    structure: { kind: "paste", from: { frameId: "one", revision: editableDoc.revision },
      items: [{ nodeId: "heading", duplicate: expect.stringMatching(/^copy-/) }] },
  } });
});

it("nudges a selection from its own offsets and publishes just one update on save", async () => {
  const doc = { ...editableDoc, layers: editableDoc.layers.map(layer => layer.id === "subtitle"
    ? { ...layer, box: { ...layer.box, offset: { x: 5, y: -2 } } } : layer) };
  vm.layers.mockResolvedValueOnce(doc);
  await selectPlacedFrame();
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Title");
  await pickEditableLayer("Caption", true);
  const nudge = (key: string, shiftKey = false) => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, shiftKey, bubbles: true, cancelable: true }));
  });
  nudge("ArrowRight", true);
  nudge("ArrowUp");
  expect(vm.layers).toHaveBeenCalledOnce();
  expect(control("Save changes").hasAttribute("disabled")).toBe(false);
  vm.layers.mockResolvedValueOnce({ ...doc, restore: crypto.randomUUID() });
  await act(async () => control("Save changes").click());
  expect(vm.layers.mock.calls[1]?.[3].patch.updates).toEqual(expect.arrayContaining([
    { nodeId: "heading", styles: { translate: "10px -1px" } }, { nodeId: "subtitle", styles: { translate: "15px -3px" } },
  ]));
});

it("offers the shared page tools on capable workers and commits a new frame only on release", async () => {
  vm.board.mockReset();
  await selectPlacedFrame(true, false, true);
  for (const label of ["Frame tool", "Rectangle tool", "Text tool", "Note tool", "Live page tool", "Ask agent"])
    expect(control(label), label).toBeTruthy();
  const canvas = container.querySelector("canvas")!;
  act(() => control("Frame tool").click());
  act(() => {
    canvas.dispatchEvent(new MouseEvent("pointerdown", { clientX: 250, clientY: 150 }));
    canvas.dispatchEvent(new MouseEvent("pointermove", { clientX: 400, clientY: 300 }));
  });
  expect(vm.board).not.toHaveBeenCalled();
  vm.board.mockResolvedValueOnce({ canvasRevision: "f".repeat(64), restore: crypto.randomUUID() });
  await act(async () => { canvas.dispatchEvent(new MouseEvent("pointerup", { clientX: 400, clientY: 300 })); });
  expect(vm.board).toHaveBeenCalledOnce();
  expect(vm.board.mock.calls[0]?.[1]).toMatchObject({ pageId: "home", revision: "a".repeat(64),
    action: { kind: "create", tool: "frame", width: expect.any(Number) } });
  // Another writer restored the original canvas before our catalog read finished.
  expect((control("Frame tool") as HTMLButtonElement).disabled).toBe(false);
  expect(control("Undo edit")).toBeNull();
});

it("defers a cut until paste and sends both checked frame references together", async () => {
  vm.board.mockReset();
  vm.layers.mockResolvedValueOnce(editableDoc);
  await selectPlacedFrame(true, true, true);
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Title");
  const data = new Map<string, string>();
  const send = async (type: string) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: (k: string) => data.get(k), setData: (k: string, v: string) => data.set(k, v) } });
    await act(async () => { document.activeElement!.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  expect(await send("cut")).toBe(true);
  expect(vm.board).not.toHaveBeenCalled();
  await act(async () => control("Finish editing").click());
  const canvas = container.querySelector("canvas")!;
  for (const type of ["pointerdown", "pointerup"])
    act(() => { canvas.dispatchEvent(new MouseEvent(type, { clientX: 580, clientY: 300 })); });
  const second = { ...editableDoc, revision: "f".repeat(64) };
  vm.layers.mockResolvedValueOnce(second);
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Container");
  vm.board.mockResolvedValueOnce({ canvasRevision: "a".repeat(64), restore: crypto.randomUUID() });
  expect(await send("paste")).toBe(true);
  expect(vm.board.mock.calls[0]?.[1].action).toEqual({ kind: "move", ids: ["heading"], parent: "root",
    from: "one", to: "two", sourceRevision: editableDoc.revision, destinationRevision: second.revision });
});

it("keeps a saved in-view note visible after a catalog refresh without loading a Mac iframe", async () => {
  await selectPlacedFrame(true, false, true);
  const dir = scene.directories[0]!, page = dir.pages[0]!;
  const frames = [{ ...page.frames[0]!, placement: { x: 0, y: 0, z: 0 } }];
  const items = [{ id: "memo", kind: "note", text: "Keep me visible", x: 60, y: 60, width: 210, height: 140 },
    { id: "site", kind: "live", url: "http://localhost:5173", x: 400, y: 20, width: 360, height: 200 }];
  vm.catalog.mockResolvedValue({ layers: true, board: true, directories: [
    { ...dir, revision: "d".repeat(64), pages: [{ ...page, frames, items }] },
  ] });
  await agentFinished();
  expect(container.textContent).toContain("Keep me visible");
  expect(container.textContent).toContain("Preview in VM");
  expect(container.querySelector("iframe")).toBeNull();
});

it("undos the latest frame layer after leaving its editor on a page with shared history", async () => {
  vm.layers.mockResolvedValueOnce(editableDoc);
  await selectPlacedFrame(true, false, true);
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Title");
  act(() => changeField(control("Text content"), "Updated"));
  const restore = crypto.randomUUID();
  vm.layers.mockResolvedValueOnce({ ...editableDoc, revision: "d".repeat(64), restore });
  await act(async () => control("Save changes").click());
  await act(async () => control("Finish editing").click());
  vm.layers.mockResolvedValueOnce({ ...editableDoc, restore: crypto.randomUUID() });
  await act(async () => control("Undo edit").click());
  expect(vm.layers.mock.calls[2]?.[3].patch).toEqual({ restore });
  expect(control("Redo edit")).toBeTruthy();
});

it("uses frame presets and defers a top-level text file until its inline draft commits", async () => {
  vm.board.mockReset();
  await selectPlacedFrame(true, false, true);
  act(() => control("Frame tool").click());
  expect(control("Frame presets")).toBeTruthy();
  act(() => control("Text tool").click());
  const canvas = container.querySelector("canvas")!;
  for (const type of ["pointerdown", "pointerup"])
    act(() => { canvas.dispatchEvent(new MouseEvent(type, { clientX: 320, clientY: 190 })); });
  expect(vm.board).not.toHaveBeenCalled();
  const editor = control("New canvas text");
  editor.innerText = "First title";
  act(() => { editor.dispatchEvent(new Event("input", { bubbles: true })); });
  vm.board.mockResolvedValueOnce({ canvasRevision: "e".repeat(64), restore: crypto.randomUUID() });
  await act(async () => { editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })); });
  expect(vm.board.mock.calls[0]?.[1].action).toMatchObject({ kind: "create", tool: "text", text: "First title" });
});

it("returns the active chat composer when the Cloud canvas hides", async () => {
  const { chats, activeChatId } = useWorkspaceStore.getState();
  useWorkspaceStore.setState({ activeChatId: "cloud-chat", chats: [{ id: "cloud-chat", folder: firstWorkspace } as typeof chats[number]] });
  const release = registerCanvasComposerHost("cloud-chat");
  try {
    await selectPlacedFrame(true, false, true);
    await act(async () => control("Ask agent").click());
    expect(readCanvasComposer()).toMatchObject({ owner: firstWorkspace, chatId: "cloud-chat" });
    expect(readCanvasComposer()?.element).toBe(container.querySelector("[data-design-canvas-ask]"));
    vm.active = false;
    await render();
    expect(readCanvasComposer()).toBeNull();
  } finally {
    act(() => { release(); useWorkspaceStore.setState({ chats, activeChatId }); });
  }
});

it("drafts a component request that names the Design folder from where the agent runs", async () => {
  const { chats, activeChatId } = useWorkspaceStore.getState();
  useWorkspaceStore.setState({ activeChatId: "cloud-chat", chats: [{ id: "cloud-chat", folder: firstWorkspace } as typeof chats[number]] });
  const delivered: ComposerFileDelivery[] = [];
  const releases = [registerCanvasComposerHost("cloud-chat"), registerLiveChatFileStager("cloud-chat", delivery => !!delivered.push(delivery))];
  try {
    await selectPlacedFrame(true, false, true, false, true);
    const dir = scene.directories[0]!, page = dir.pages[0]!;
    vm.catalog.mockResolvedValue({ editing: true, board: true, layers: true, directories: [{ ...dir, revision: "b".repeat(64), pages: [
      { ...page, frames: [{ ...page.frames[0]!, file: "home/first.html", placement: { x: 0, y: 0, z: 0 } }] }] }] });
    await agentFinished();
    act(() => control("Toggle properties panel").click());
    await act(async () => Array.from(container.querySelectorAll("button")).find(node => node.textContent === "Draft component request")!.click());
    expect(delivered).toHaveLength(1);
    const text = await new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsText(delivered[0]!.files[0]!);
    });
    expect(text).toContain('"home/first.html" in the Design directory "folder of org/app/Design"');
  } finally {
    act(() => { releases.forEach(release => release()); useWorkspaceStore.setState({ chats, activeChatId }); });
  }
});

it("keeps only the most recent explicit Live Page preview and releases it when hidden", async () => {
  vm.live.mockReset().mockResolvedValue({ png: "picture" });
  await selectPlacedFrame(true, false, true);
  const dir = scene.directories[0]!, page = dir.pages[0]!;
  const items = ["first", "second"].map((id, i) => ({
    id, kind: "live", url: "http://localhost:5173/" + id, x: i * 400, y: 10, width: 360, height: 200,
  }));
  vm.catalog.mockResolvedValue({ layers: true, board: true, directories: [
    { ...dir, revision: "d".repeat(64), pages: [{ ...page, frames: [], items }] },
  ] });
  await agentFinished();
  expect(vm.live).not.toHaveBeenCalled();
  const preview = () => Array.from(container.querySelectorAll("button")).find(node => node.textContent === "Preview in VM")!;
  await act(async () => preview().click());
  expect(vm.live.mock.calls[0]?.[1]).toMatchObject({ itemId: "first", url: items[0]!.url, pageId: "home" });
  await act(async () => preview().click());
  expect(vm.live).toHaveBeenCalledTimes(2);
  expect(container.querySelectorAll('img[alt="VM page"]')).toHaveLength(1);
  vm.active = false;
  await render();
  expect(container.querySelector('img[alt="VM page"]')).toBeNull();
});

it("routes the native Edit menu to the active Cloud canvas and serializes rapid undo then redo", async () => {
  vm.layers.mockResolvedValueOnce(editableDoc);
  await selectPlacedFrame(true, false, true);
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Title");
  act(() => changeField(control("Text content"), "New heading"));
  const restore = crypto.randomUUID(), redo = crypto.randomUUID();
  vm.layers.mockResolvedValueOnce({ ...editableDoc, revision: "d".repeat(64), restore });
  await act(async () => control("Save changes").click());
  await act(async () => control("Finish editing").click());
  const canvas = container.querySelector("canvas")!;
  act(() => canvas.focus());
  let finish!: (value: unknown) => void;
  vm.layers.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vm.layers.mockResolvedValueOnce({ ...editableDoc, revision: "d".repeat(64), restore: crypto.randomUUID() });
  await act(async () => {
    expect(dispatchFocusedDesignHistory("undo")).toBe(true);
    expect(dispatchFocusedDesignHistory("redo")).toBe(true);
  });
  expect(vm.layers.mock.calls[2]?.[3].patch).toEqual({ restore });
  expect(vm.layers).toHaveBeenCalledTimes(3);
  await act(async () => finish({ ...editableDoc, restore: redo }));
  expect(vm.layers.mock.calls[3]?.[3].patch).toEqual({ restore: redo });
  vm.active = false;
  await render();
  expect(dispatchFocusedDesignHistory("undo")).toBe(false);
});

it("follows undo to the owning page and keeps redo through a page switch", async () => {
  vm.layers.mockResolvedValueOnce(editableDoc);
  await selectPlacedFrame(true, false, true, true);
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Title");
  act(() => changeField(control("Text content"), "First change"));
  const restore = crypto.randomUUID();
  vm.layers.mockResolvedValueOnce({ ...editableDoc, revision: "d".repeat(64), restore });
  await act(async () => control("Save changes").click());
  await act(async () => control("Finish editing").click());
  const selectPage = async () => {
    const trigger = container.querySelector<HTMLElement>("[data-design-page-trigger]")!;
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const other = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent === "Other");
    await act(async () => other!.click());
  };
  await selectPage();
  expect(control("Page: Other")).toBeTruthy();
  vm.layers.mockResolvedValueOnce({ ...editableDoc, restore: crypto.randomUUID() });
  await act(async () => control("Undo edit").click());
  expect(vm.layers.mock.calls[2]?.[3].patch).toEqual({ restore });
  expect(control("Page: Home")).toBeTruthy();
  expect(control("Redo edit")).toBeTruthy();
});

async function chooseRepository(name: string) {
  Element.prototype.scrollIntoView ??= () => {};
  const press = (target: HTMLElement) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await press(control("Repository"));
  await press([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === name)!);
  expect(control("Repository").textContent).toBe(name);
}

describe("undo in a workspace of several repositories", () => {
  const scenes = (revision = "a") => async (_folder: string, repository: string) => ({ layers: true, board: true, directories: ["Design", "Shop"].map(name => ({
    directory: name, directoryId: `${repository}/${name}`, revision: revision.repeat(64), pages: ["Home", "Other"].map(title => ({ id: title.toLowerCase(), title,
      frames: [{ id: "one", title: "First", width: 800, height: 600, placement: { x: 0, y: 0, z: 0 } }] })) })) });
  /** Saves words in the frame shown and answers with the way back. */
  async function edit(words: string) {
    const canvas = container.querySelector("canvas")!;
    Object.assign(canvas, { setPointerCapture() {}, hasPointerCapture: () => false });
    for (const type of ["pointerdown", "pointerup"]) act(() => { canvas.dispatchEvent(new MouseEvent(type, { clientX: 400, clientY: 300 })); });
    vm.layers.mockResolvedValueOnce(editableDoc);
    await act(async () => control("Edit frame").click());
    await pickEditableLayer("Title");
    act(() => changeField(control("Text content"), words));
    const restore = crypto.randomUUID();
    vm.layers.mockResolvedValueOnce({ ...editableDoc, revision: "d".repeat(64), restore });
    await act(async () => control("Save changes").click());
    await act(async () => control("Finish editing").click());
    return restore;
  }
  async function choose(trigger: string, role: string, name: string) {
    await act(async () => { container.querySelector(trigger)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await act(async () => [...document.querySelectorAll<HTMLElement>(`[role="${role}"]`)].find(item => item.textContent === name)!.click());
  }

  beforeEach(async () => {
    vm.repositories = ["org/app", "org/web"];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(600);
    vm.catalog.mockImplementation(scenes());
    vm.preview.mockImplementation(() => new Promise(() => {}));
    await render();
  });

  it("keeps each repository's steps, and opens it where it was left", async () => {
    await choose("[data-design-directory-trigger]", "menuitem", "Shop");
    await choose("[data-design-page-trigger]", "menuitemradio", "Other");
    const app = await edit("In the app");
    await chooseRepository("org/web");
    expect(control("Undo edit")).toBeNull();
    const web = await edit("On the web");
    for (const [repository, token, directory, page] of [["org/app", app, "Shop", "Other"], ["org/web", web, "Design", "Home"]] as const) {
      await chooseRepository(repository);
      expect(container.querySelector("[data-design-directory-trigger]")!.textContent).toBe(directory);
      expect(control(`Page: ${page}`)).toBeTruthy();
      vm.layers.mockResolvedValueOnce({ ...editableDoc, restore: crypto.randomUUID() });
      await act(async () => control("Undo edit").click());
      expect(vm.layers.mock.calls.at(-1)![1]).toMatchObject({ repository, directory });
      expect(vm.layers.mock.calls.at(-1)![3].patch).toEqual({ restore: token });
      expect((control("Undo edit") as HTMLButtonElement).disabled).toBe(true);
      expect((control("Redo edit") as HTMLButtonElement).disabled).toBe(false);
    }
  });

  it("drops the steps of a canvas that changed while another repository was open", async () => {
    await edit("In the app");
    await chooseRepository("org/web");
    vm.catalog.mockImplementation(scenes("c"));
    await chooseRepository("org/app");
    expect(control("Page: Home")).toBeTruthy();
    expect(control("Undo edit")).toBeNull();
  });
});

it("focuses a VM page on open, keeps Backspace inside it, and retires input on hide", async () => {
  vm.board.mockReset();
  const session = crypto.randomUUID();
  vm.live.mockReset().mockResolvedValue({ png: "page", session });
  await selectPlacedFrame(true, false, true);
  const dir = scene.directories[0]!, page = dir.pages[0]!;
  const items = [{ id: "site", kind: "live", url: "http://localhost:5173/demo", x: 0, y: 0, width: 360, height: 200 }];
  vm.catalog.mockResolvedValue({ layers: true, board: true, interaction: true, directories: [
    { ...dir, revision: "d".repeat(64), pages: [{ ...page, frames: [], items }] },
  ] });
  await agentFinished();
  const open = Array.from(container.querySelectorAll("button")).find(node => node.textContent === "Preview in VM")!;
  await act(async () => open.click());
  const app = control("Interact with VM page");
  expect(app).toBeTruthy();
  await act(async () => {
    app.focus();
    app.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
  });
  expect(vm.board).not.toHaveBeenCalled();
  expect(vm.live.mock.calls[1]?.[1].input).toMatchObject({ kind: "key", key: "Backspace", session });
  let resume!: (response: unknown) => void;
  vm.live.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
  act(() => {
    for (const key of "hello") app.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  expect(vm.live).toHaveBeenCalledTimes(3);
  await act(async () => resume({ png: "page", session }));
  expect(vm.live).toHaveBeenCalledTimes(4);
  expect(vm.live.mock.calls.at(-1)?.[1].input).toEqual({ kind: "type", text: "ello", session });
  vm.active = false;
  await render();
  expect(vm.live.mock.calls.at(-1)?.[1].input).toMatchObject({ kind: "close", session });
});

it("will not lend a different workspace's writable chat to the VM picker", async () => {
  const { chats, activeChatId } = useWorkspaceStore.getState();
  useWorkspaceStore.setState({ activeChatId: "foreign", chats: [{ id: "foreign", folder: "/local/workspace" } as typeof chats[number]] });
  const release = registerCanvasComposerHost("foreign");
  try {
    await selectPlacedFrame(true, false, true);
    await act(async () => control("Ask agent").click());
    expect(readCanvasComposer()).toBeNull();
  } finally { act(() => { release(); useWorkspaceStore.setState({ chats, activeChatId }); }); }
});

it("retires an invalid history branch when the worker rejects an exact source revision", async () => {
  vm.layers.mockResolvedValueOnce(editableDoc);
  await selectPlacedFrame(true, false, true);
  await act(async () => control("Edit frame").click());
  await pickEditableLayer("Title");
  act(() => changeField(control("Text content"), "Edited heading"));
  vm.layers.mockResolvedValueOnce({ ...editableDoc, revision: "d".repeat(64), restore: crypto.randomUUID() });
  await act(async () => control("Save changes").click());
  await act(async () => control("Finish editing").click());
  vm.layers.mockRejectedValueOnce(Object.assign(new Error("changed"), { code: "conflict" }));
  await act(async () => control("Undo edit").click());
  expect(control("Undo edit")).toBeNull();
  expect(control("Redo edit")).toBeNull();
  expect(vm.layers).toHaveBeenCalledTimes(3);
});

it("receives changed VM frames without a timer and drops a late picture on hide", async () => {
  const session = crypto.randomUUID();
  let finish!: (image: { png: string }) => void;
  vm.live.mockReset().mockResolvedValueOnce({ png: "first", session })
    .mockResolvedValueOnce({ png: "updated" }).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue(undefined);
  await selectPlacedFrame(true, false, true);
  const dir = scene.directories[0]!, page = dir.pages[0]!;
  const items = [{ id: "site", kind: "live", url: "http://localhost:5173/demo", x: 0, y: 0, width: 360, height: 200 }];
  vm.catalog.mockResolvedValue({ layers: true, board: true, interaction: true, liveApp: true, directories: [
    { ...dir, revision: "d".repeat(64), pages: [{ ...page, frames: [], items }] },
  ] });
  await agentFinished();
  expect(vm.live).not.toHaveBeenCalled();
  const open = Array.from(container.querySelectorAll("button")).find(node => node.textContent === "Preview in VM")!;
  await act(async () => open.click());
  expect(vm.live.mock.calls[0]?.[1].input).toEqual({ kind: "open", app: true });
  expect(vm.live.mock.calls[1]?.[1].input).toEqual({ kind: "next", session });
  expect(container.querySelector('img[alt="VM page"]')?.getAttribute("src")).toContain("updated");
  expect(vm.live).toHaveBeenCalledTimes(3);
  vm.active = false;
  await render();
  expect(vm.live.mock.calls[2]?.[2].aborted).toBe(true);
  await act(async () => finish({ png: "late" }));
  expect(container.querySelector('img[alt="VM page"]')).toBeNull();
  expect(vm.live.mock.calls.at(-1)?.[1].input).toEqual({ kind: "close", session });
});

it("moves a registered frame on release, cancels a lost pointer and exposes the shared geometry controls", async () => {
  vm.board.mockReset().mockReturnValue(new Promise(() => {}));
  await selectPlacedFrame(true, false, true, false, true);
  const canvas = container.querySelector("canvas")!;
  const pointer = (type: string, x: number) => act(() => {
    canvas.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 300 }));
  });
  act(() => control("Toggle properties panel").click());
  expect((control("Frame name") as HTMLInputElement).value).toBe("First");
  expect(container.querySelector("[data-design-frame-handles]")).toBeTruthy();
  pointer("pointerdown", 400);
  pointer("pointermove", 432);
  pointer("pointercancel", 432);
  pointer("pointerdown", 400);
  pointer("pointermove", 432);
  expect(vm.board).not.toHaveBeenCalled();
  pointer("pointerup", 432);
  expect(vm.board).toHaveBeenCalledTimes(1);
  expect(vm.board.mock.calls[0]?.[1]).toMatchObject({ pageId: "home", revision: "a".repeat(64),
    action: { kind: "frames", changes: [{ id: "one", x: expect.any(Number), y: 0 }] } });
  expect(vm.layers).not.toHaveBeenCalled();
});

it("only allows top-level nudge on a worker advertising canvas editing", async () => {
  vm.board.mockReset();
  await selectPlacedFrame(true, false, true);
  const canvas = container.querySelector("canvas")!;
  act(() => { canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
  expect(vm.board).not.toHaveBeenCalled();
  expect(container.querySelector("[data-design-frame-handles]")).toBeNull();
});
