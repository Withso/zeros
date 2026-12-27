// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { PaletteEntry } from "../command-palette-model";
import { resetSidebarCollapsedForTests, setSidebarCollapsed, sidebarCollapsed } from "../sidebar-collapsed";
import { enterPeekIcon, PEEK_INTENT_MS, resetSidebarPeekForTests, setSidebarOnPage, sidebarPeekPhase } from "../sidebar-peek";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Palette = { entries: PaletteEntry[]; onSelect(entry: PaletteEntry): void };
const shown = vi.hoisted(() => ({ palette: null as unknown }));
vi.mock("../command-palette", () => ({ CommandPalette: (props: unknown) => { shown.palette = props; return null; } }));
vi.mock("../add-project-provider", () => ({ useAddProject: () => ({}) }));
vi.mock("../../features/agent/sessions-hooks", async original => ({ ...await original<object>(), useAgentSessions: () => ({}) }));
vi.mock("../../state/use-active-workspace", () => ({ useActiveWorkspace: () => ({ workspace: null, repositoryWorkspace: null, project: null, folder: null, repository: null, loading: false }) }));
vi.mock("../../state/use-projects", async original => ({ ...await original<object>(), useLiveWorkspaces: () => ({ workspaces: [], loading: false }) }));
const { CommandPaletteController } = await import("../command-palette-controller");

let root: Root;
const entry = () => (shown.palette as Palette).entries.find(({ id }) => id === "action:toggle-sidebar");
const open = () => act(() => root.render(createElement(CommandPaletteController, { onDismiss: () => {}, onShowShortcuts: () => {}, revealWorkbench: () => {}, toggleWorkbench: () => {} } as never)));
const choose = () => act(async () => { (shown.palette as Palette).onSelect(entry()!); });

beforeEach(() => {
  resetSidebarPeekForTests();
  resetSidebarCollapsedForTests();
  root = createRoot(document.createElement("div"));
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

it("offers Toggle sidebar only where the page has one", () => {
  open();
  expect(entry()).toBeDefined();
  act(() => setSidebarOnPage(false));
  expect(entry()).toBeUndefined();
  act(() => setSidebarOnPage(true));
  expect(entry()).toBeDefined();
});

it("hides the sidebar, and keeps one that only peeks out", async () => {
  setSidebarCollapsed(false);
  open();
  await choose();
  expect(sidebarCollapsed()).toBe(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
  act(() => { enterPeekIcon(); vi.advanceTimersByTime(PEEK_INTENT_MS); vi.advanceTimersToNextFrame(); vi.advanceTimersToNextFrame(); });
  expect(sidebarPeekPhase()).toBe("open");
  await choose();
  expect([sidebarCollapsed(), sidebarPeekPhase()]).toEqual([false, "docking-start"]);
});
