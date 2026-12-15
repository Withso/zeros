// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../../../state/projects-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ existing: vi.fn(async (paths: string[]) => paths) }));
vi.mock("../../../platform/runtime", async (original) => ({
  ...(await original<typeof import("../../../platform/runtime")>()),
  nativeExistingFolders: mocks.existing,
}));
vi.mock("../../../features/repositories/repository-icon", () => ({ RepositoryIcon: () => null }));

import { LocalProjectPicker } from "../local-project-picker";
import { setSetting } from "../../../platform/settings";

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
beforeEach(() => {
  mocks.existing.mockImplementation(async (paths: string[]) => paths);
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  setSetting("recent-projects-v1", []);
  vi.clearAllMocks();
});

const project = (name: string) =>
  ({ id: name, name, repoRoot: `/code/${name}`, repoSlug: name, originUrl: null, addedAt: 0 }) as Project;
const recent = (...names: string[]) =>
  setSetting("recent-projects-v1", names.map((name, index) => ({ path: `/code/${name}`, name, lastOpened: 100 - index })));

async function render(open = vi.fn()) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(LocalProjectPicker, {
      projects: [project("registered")], selected: null, open: true, onOpenChange: vi.fn(), disabled: false,
      onSelect: vi.fn(), warm: vi.fn(), onOpenProject: open, onOpenGithubProject: vi.fn(), onQuickStart: vi.fn(),
    }));
  });
  return open;
}
const menuItem = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent === name);

async function openSubmenu() {
  const trigger = menuItem("Open project")!;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

describe("Open project's recent folders", () => {
  it("lists up to five recent folders that are not projects now and still exist", async () => {
    recent("registered", "a", "gone", "b", "c", "d", "e", "f");
    mocks.existing.mockImplementation(async (paths: string[]) => paths.filter(path => path !== "/code/gone"));
    const open = await render();
    expect(mocks.existing).toHaveBeenCalledWith(["/code/a", "/code/gone", "/code/b", "/code/c", "/code/d", "/code/e", "/code/f"]);
    await openSubmenu();
    const sub = [...document.querySelectorAll('[role="menu"]')].at(-1)!;
    expect([...sub.querySelectorAll('[role="menuitem"]')].map(node => node.textContent))
      .toEqual(["a", "b", "c", "d", "e", "Browse…"]);
    act(() => menuItem("b")!.click());
    expect(open).toHaveBeenCalledWith("/code/b");
  });

  it("keeps Open project a single folder-picker action without recent folders", async () => {
    recent("registered");
    const open = await render();
    expect(mocks.existing).not.toHaveBeenCalled();
    act(() => menuItem("Open project")!.click());
    expect(open).toHaveBeenCalledWith();
  });
});
