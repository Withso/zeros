// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { CloudDesignPreview } from "../cloud-design-preview";
import { DesignScene } from "../design-scene";
import { attachDesignScene, type SceneView } from "../design-scene-viewport";

const vm = vi.hoisted(() => ({ catalog: vi.fn(), preview: vi.fn(), active: true, generation: 0 }));
vi.mock("../../../shell/use-git-refresh-key", () => ({ useGitRefreshKey: () => vm.generation }));
vi.mock("../../../shell/workbench/tab-status", () => ({
  WorkbenchTabToolbar: ({ children }: React.PropsWithChildren) => children,
  useWorkbenchTabActive: () => vm.active,
}));
vi.mock("../../../platform/bridge/direct-design", () => ({
  cloudDesignTarget: () => ({ repositories: ["org/app"] }),
  directDesignCatalog: vm.catalog, directDesignPreview: vm.preview, directDesignPicture: vm.preview,
}));

const scene = { directories: [{ directory: "Design", directoryId: "design_one", revision: "a".repeat(64), pages: [
  { id: "home", title: "Home", frames: [{ id: "one", title: "First", width: 800, height: 600 }] },
] }] };
let container: HTMLDivElement, root: Root;
const render = (folder = "cloud://owner/first") => act(async () => {
  root.render(React.createElement(TooltipProvider, null, React.createElement(CloudDesignPreview, { folder, key: folder })));
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vm.active = true;
  vm.generation = 0;
  vm.catalog.mockReset().mockResolvedValue(scene);
  vm.preview.mockReset().mockResolvedValue({ png: "first" });
});

afterEach(() => {
  act(() => root.unmount());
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
  vm.generation++;
  await render();
  expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
  expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,first");
  expect(vm.preview.mock.calls.at(-1)![3]).toEqual({ png: "first" });
  const signal = vm.preview.mock.calls.at(-1)![2] as AbortSignal;
  vm.active = false;
  await render();
  expect(signal.aborted).toBe(true);
  vm.generation++;
  await render();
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
  vm.generation++;
  await render();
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
    pointer("pointermove", 180);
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
  vm.generation++;
  await render();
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
