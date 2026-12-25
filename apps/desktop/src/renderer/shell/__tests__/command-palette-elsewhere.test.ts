// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { restoreWorkspaceWithFeedback } from "../../state/archive-actions";
import type { MachineWorkspaceList } from "../sidebar-machine-workspace";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Palette = Parameters<typeof import("../command-palette").CommandPalette>[0];
const mocks = vi.hoisted(() => ({ palette: undefined as unknown, list: undefined as unknown, live: [] as unknown[], open: vi.fn(async () => true), restore: vi.fn(async () => {}), chats: vi.fn(() => [] as unknown[]) }));
vi.mock("../command-palette", () => ({ CommandPalette: (props: unknown) => { mocks.palette = props; return null; } }));
vi.mock("../add-project-provider", () => ({ useAddProject: () => ({}) }));
vi.mock("../../features/agent/sessions-hooks", async original => ({ ...await original<object>(), useAgentSessions: () => ({}) }));
vi.mock("../../features/remote-hosts/machine-workspaces", () => ({ useMachineWorkspaceList: () => mocks.list }));
vi.mock("../../features/remote-hosts/remote-preview", async original => ({ ...await original<object>(), knownRemoteChats: mocks.chats }));
vi.mock("../../features/remote-hosts/open-remote-workspace", async original => ({ ...await original<object>(), openRemoteWorkspace: mocks.open }));
vi.mock("../../state/use-projects", async original => ({ ...await original<object>(), useLiveWorkspaces: () => ({ workspaces: mocks.live, loading: false }) }));
vi.mock("../../state/archive-actions", async original => ({ ...await original<object>(), restoreWorkspaceWithFeedback: mocks.restore }));

const { parseRemoteWorkspaceKey } = await import("@zeros/protocol/remote-host");
const { remoteWorkspaceRow } = await import("../../platform/bridge/remote-panel-requests");
const { CommandPaletteController } = await import("../command-palette-controller");
const key = (last: number) => `remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-22222222222${last}`;
const row = (last: number, label: string) => ({ key: key(last), label, updatedAt: 5, repository: { key: "h:web", name: "web" } });
const palette = () => mocks.palette as Palette;
const shown = () => palette().entries.filter(entry => entry.category === "workspaces");
const only = (filter: "active" | "archived" | "all") => act(() => { palette().onCategoryChange("workspaces"); palette().onWorkspaceFilterChange(filter); });
const restored = () => mocks.restore.mock.calls as unknown as Parameters<typeof restoreWorkspaceWithFeedback>[];

let root: Root;
const show = () => act(() => root.render(createElement(CommandPaletteController, { onDismiss: () => {}, onShowShortcuts: () => {}, revealWorkbench: () => {}, toggleWorkbench: () => {} } as never)));
beforeEach(() => {
  mocks.live = [];
  mocks.list = { rows: [row(1, "Fix the export")], archived: [{ ...row(2, "Old login"), archivedAt: 9 }] } as unknown as MachineWorkspaceList;
  root = createRoot(document.createElement("div"));
  show();
});
afterEach(() => { act(() => root.unmount()); vi.clearAllMocks(); });

it("finds what is archived on another computer where archived ones are shown", () => {
  expect(shown().map(entry => entry.label)).toEqual(["Fix the export"]);
  only("archived");
  expect(shown()).toMatchObject([{ label: "Old login", group: "Archived workspaces", secondary: "unarchive", timestamp: 9, workspace: { projectName: "web", state: "Archived" } }]);
  only("all");
  expect(shown().map(entry => entry.label)).toEqual(["Old login", "Fix the export"]);
});

it("brings it back and opens it there, by Enter as by ⌘Enter", () => {
  only("archived");
  const [entry] = shown();
  act(() => { palette().onSelect(entry!); });
  act(() => { palette().onSecondarySelect!(entry!); });
  expect(restored().map(([workspace]) => [workspace.path, workspace.placement])).toEqual([[key(2), "remote"], [key(2), "remote"]]);
  expect(mocks.open).not.toHaveBeenCalled();
  for (const [workspace, options] of restored()) options!.onRestored!({ workspace: { ...workspace, archivedAt: null } } as never);
  expect(mocks.open.mock.calls).toEqual([[key(2)], [key(2)]]);
});

it("opens one that isn't archived as before, and names no chats of an archived one", () => {
  act(() => { palette().onSelect(shown()[0]!); });
  expect([mocks.open.mock.calls, restored()]).toEqual([[[key(1)]], []]);
  expect(mocks.chats.mock.calls.map(call => (call as unknown[])[1])).toEqual([key(1)]);
});

it("follows that computer's list while it is open", () => {
  only("archived");
  mocks.list = { ...mocks.list as MachineWorkspaceList, archived: [{ ...row(3, "Old signup"), archivedAt: 10 }] };
  show();
  expect(shown().map(entry => entry.label)).toEqual(["Old signup"]);
});

it("counts one that this window still has open as archived, once its computer says so", () => {
  const target = parseRemoteWorkspaceKey(key(2))!;
  mocks.live = [{ ...remoteWorkspaceRow(target, { branch: "main", title: "Old login" }), lastActiveAt: 7 }];
  show();
  expect(shown().map(entry => entry.label)).toEqual(["Fix the export"]);
  only("archived");
  expect(shown().map(entry => entry.label)).toEqual(["Old login"]);
});
