// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { CloudDesignPreview } from "../cloud-design-preview";

const vm = vi.hoisted(() => ({ catalog: vi.fn(), preview: vi.fn(), active: true, generation: 0 }));
vi.mock("../../../shell/use-git-refresh-key", () => ({ useGitRefreshKey: () => vm.generation }));
vi.mock("../../../shell/workbench/tab-status", () => ({
  WorkbenchTabToolbar: ({ children }: React.PropsWithChildren) => children,
  useWorkbenchTabActive: () => vm.active,
}));
vi.mock("../../../platform/bridge/direct-design", () => ({
  cloudDesignTarget: () => ({ repositories: ["org/app"] }),
  directDesignCatalog: vm.catalog, directDesignPreview: vm.preview,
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
