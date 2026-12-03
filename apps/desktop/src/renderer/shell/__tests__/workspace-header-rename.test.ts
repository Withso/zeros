// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";
import { WorkspaceHeader } from "../conversation/workspace-header";

const { localDetails, runtime, rename, commit } = vi.hoisted(() => ({
  localDetails: vi.fn((_props: { onRename?: (title: string) => Promise<void> }) => null),
  runtime: vi.fn(() => ({ ready: true })),
  rename: vi.fn(),
  commit: vi.fn(),
}));

vi.mock("../conversation/local-workspace-details", () => ({ LocalWorkspaceDetails: localDetails }));
vi.mock("../conversation/session-switcher", () => ({ SessionSwitcher: () => null, SessionActionsMenu: () => null }));
vi.mock("../../platform/runtime", async importOriginal => ({
  ...await importOriginal<typeof import("../../platform/runtime")>(), useNativeRuntime: runtime,
}));
vi.mock("../../platform/git", async importOriginal => ({
  ...await importOriginal<typeof import("../../platform/git")>(), workspaceRename: rename,
}));
vi.mock("../../state/use-projects", async importOriginal => ({
  ...await importOriginal<typeof import("../../state/use-projects")>(), commitWorkspaceTitle: commit,
}));

const workspace = { id: "ws-a", repoSlug: "repo", path: "/fixture", branch: "zeros/a" } as Workspace;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  runtime.mockReturnValue({ ready: true });
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function header(owner: Workspace, readOnly = false) {
  act(() => root.render(createElement(WorkspaceHeader, { owner, folder: owner.path, name: "w-1", title: "Before", readOnly })));
  return localDetails.mock.lastCall?.[0];
}

it("publishes the managed Local title only after the engine confirms it", async () => {
  rename.mockResolvedValue("கோடு");
  const details = header(workspace);
  await details?.onRename?.("கோடு".normalize("NFD"));
  expect(rename).toHaveBeenCalledExactlyOnceWith(workspace.id, "கோடு".normalize("NFD"));
  expect(commit).toHaveBeenCalledExactlyOnceWith(workspace.id, workspace.repoSlug, "கோடு");
});

it("hides title editing on Local main and in read-only or remote views", () => {
  expect(header({ ...workspace, id: "local:repo" })).toBeDefined();
  expect(localDetails.mock.lastCall?.[0].onRename).toBeUndefined();
  expect(header(workspace, true)?.onRename).toBeUndefined();
  runtime.mockReturnValue({ ready: false });
  expect(header(workspace)?.onRename).toBeUndefined();
});
