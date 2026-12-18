// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { refreshGitAfterAgentTurns, resetGitRefreshKeysForTests } from "../../../shell/use-git-refresh-key";
import type { Workspace } from "../../../platform/git";
import { DesignWorkbenchSurface } from "../design-workbench-surface";
import { DesignFrameList } from "../design-frame-picker";
import { DesignScene } from "../design-scene";
import { attachDesignScene, type SceneView } from "../design-scene-viewport";

const vm = vi.hoisted(() => ({ catalog: vi.fn(), preview: vi.fn(), active: true }));
const firstWorkspace = "cloud://4e9321a6-0f77-4c61-8a47-adcba781f634/ab0a21ca-f72f-4ec8-9065-39577c029f44";
const agentFinished = (folder = firstWorkspace) => act(async () => { refreshGitAfterAgentTurns([folder]); });
vi.mock("../design-workspace", () => ({
  DesignWorkspaceColumn: () => { throw new Error("Unexpected Local workspace mount"); },
}));
vi.mock("../../../shell/workbench/tab-status", () => ({
  WorkbenchTabToolbar: ({ children }: React.PropsWithChildren) => children,
  useWorkbenchTabActive: () => vm.active,
}));
vi.mock("../../../platform/bridge/direct-design", () => ({
  cloudDesignTarget: (folder: string) => ({ key: folder, repositories: ["org/app"] }),
  directDesignCatalog: vm.catalog, directDesignPreview: vm.preview, directDesignPicture: vm.preview,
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
  resetGitRefreshKeysForTests();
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
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", metaKey: true }));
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
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", ctrlKey: true }));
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
