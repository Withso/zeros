// @vitest-environment jsdom
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InspectFolderResult } from "../../platform/git";
import type { Project } from "../../state/projects-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  projects: [] as Project[],
  inspect: vi.fn(),
  prepare: vi.fn(),
  pick: vi.fn(async (): Promise<string | null> => null),
  remember: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn(), success: vi.fn() }),
}));
vi.mock("../../platform/app", async (original) => {
  const listen = () => Promise.resolve(() => {});
  return {
    ...(await original<typeof import("../../platform/app")>()),
    onMenuOpenProject: listen, onProjectChanged: listen, onProjectOpenFailed: listen, onProjectOpening: listen,
    pickProjectFolder: mocks.pick,
  };
});
vi.mock("../../platform/git", async (original) => ({
  ...(await original<typeof import("../../platform/git")>()),
  workspaceInspectFolder: mocks.inspect,
}));
vi.mock("../project-folder-setup", () => ({ prepareProjectFolder: mocks.prepare }));
vi.mock("../../platform/recent-projects", async (original) => ({
  ...(await original<typeof import("../../platform/recent-projects")>()),
  rememberProject: mocks.remember,
}));
vi.mock("../create-workspace", () => ({
  repoNeedsFirstWorkspace: async () => false, createWorkspaceForProject: async () => false,
}));
vi.mock("../../state/store", () => ({ useWorkspaceDispatch: () => vi.fn() }));
vi.mock("../../state/use-open-workspace", () => ({ useOpenWorkspace: () => vi.fn() }));
vi.mock("../../features/agent/sessions-hooks", () => ({ useAgentSessions: () => ({}) }));
vi.mock("../../features/team/team-store", async (original) => ({
  ...(await original<typeof import("../../features/team/team-store")>()),
  getActiveOrganizationSnapshot: () => null,
}));
vi.mock("../../platform/runtime", async (original) => ({
  ...(await original<typeof import("../../platform/runtime")>()),
  useNativeRuntime: () => ({ ready: true }),
}));
vi.mock("../../state/use-projects", async (original) => ({
  ...(await original<typeof import("../../state/use-projects")>()),
  notifyProjectsChanged: () => {}, peekWorkspacesFor: () => [],
  useProjects: () => ({ projects: mocks.projects, refresh: () => {} }),
}));
vi.mock("../../state/projects-store", async (original) => {
  const real = await original<typeof import("../../state/projects-store")>();
  return {
    ...real,
    loadProjects: () => mocks.projects,
    upsertProject: (args: { repoRoot: string; originUrl?: string }) => {
      const repoRoot = real.normalizeProjectRoot(args.repoRoot);
      const existing = mocks.projects.find(p => p.repoRoot === repoRoot);
      if (existing) return existing;
      const project = { id: repoRoot, repoRoot, repoSlug: repoRoot, name: real.deriveProjectName(repoRoot),
        originUrl: args.originUrl ?? null, addedAt: 0 } as Project;
      mocks.projects.push(project);
      return project;
    },
  };
});
vi.mock("../../shared/ui/primitives/elements", async (original) => ({
  ...(await original<typeof import("../../shared/ui/primitives/elements")>()),
  toast: mocks.toast,
}));
vi.mock("../dialogs/quick-start", () => ({ QuickStartDialog: () => null }));
vi.mock("../dialogs/open-github-project", () => ({ OpenGithubProjectDialog: () => null }));
vi.mock("../dialogs/add-local-project", () => ({ AddLocalProjectDialog: () => null }));
vi.mock("../dialogs/publish-to-github", () => ({
  PublishToGithubDialog: ({ open, repoRoot }: { open: boolean; repoRoot: string | null }) =>
    open ? createElement("div", { "data-publish": repoRoot }) : null,
}));
vi.mock("../dialogs/initialize-project", () => ({
  InitializeProjectDialog: ({ folder, onConfirm }: { folder: string | null; onConfirm: (f: string, o: { publish: boolean }) => void }) =>
    folder ? createElement("div", null,
      createElement("button", { "data-confirm": "publish", onClick: () => onConfirm(folder, { publish: true }) }),
      createElement("button", { "data-confirm": "local", onClick: () => onConfirm(folder, { publish: false }) })) : null,
}));

import { AddProjectProvider, useAddProject, type AddProjectActions } from "../add-project-provider";

const inspected = (patch: Partial<InspectFolderResult>): InspectFolderResult => ({
  isRepo: true, isWorktree: false, originUrl: null, branch: "main", sourceTool: "unknown",
  mainRoot: null, hasCommits: true, ...patch,
});

let root: Root;
let host: HTMLDivElement;
let actions: AddProjectActions;
function Capture() {
  const value = useAddProject();
  useEffect(() => { actions = value; });
  return null;
}
beforeEach(async () => {
  mocks.projects = [];
  mocks.prepare.mockImplementation(async (_root: string, current: InspectFolderResult) =>
    current.isRepo ? current : inspected({}));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(AddProjectProvider, null, createElement(Capture))));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const publishing = () => document.querySelector("[data-publish]")?.getAttribute("data-publish") ?? null;

describe("adding a project folder", () => {
  it("adds a given folder without the folder picker and remembers it", async () => {
    mocks.inspect.mockResolvedValue(inspected({ originUrl: "https://github.com/acme/app" }));
    await act(async () => actions.openProject({ path: "/code/app" }));
    await flush();
    expect(mocks.pick).not.toHaveBeenCalled();
    expect(mocks.projects.map(p => p.repoRoot)).toEqual(["/code/app"]);
    expect(mocks.remember).toHaveBeenCalledWith("/code/app");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("waits for Create before offering to publish an empty Git repository", async () => {
    mocks.inspect.mockResolvedValue(inspected({ hasCommits: false }));
    await act(async () => actions.openProject({ path: "/code/app", onSelect: vi.fn() }));
    await flush();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
    await act(async () => actions.openProject({ path: "/code/app" }));
    await flush();
    expect(document.querySelector('[data-confirm="local"]')).not.toBeNull();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it("offers Publish to GitHub when a newly added Git folder has no remote", async () => {
    mocks.inspect.mockResolvedValue(inspected({}));
    await act(async () => actions.openProject({ path: "/code/app" }));
    await flush();
    expect(mocks.toast).toHaveBeenCalledWith("app has no remote", expect.objectContaining({
      duration: 15_000,
      aboveComposer: true,
      action: expect.objectContaining({ label: "Publish to GitHub" }),
    }));
    expect(publishing()).toBeNull();
    const [, options] = mocks.toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
    act(() => options.action.onClick());
    expect(publishing()).toBe("/code/app");
  });

  it("doesn't offer again when the folder is already a project", async () => {
    mocks.projects.push({ id: "app", repoRoot: "/code/app", repoSlug: "app", name: "app", originUrl: null, addedAt: 0 } as Project);
    mocks.inspect.mockResolvedValue(inspected({}));
    await act(async () => actions.openProject({ path: "/code/app" }));
    await flush();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("opens Publish to GitHub after Initialize when asked, and not otherwise", async () => {
    mocks.inspect.mockResolvedValue(inspected({ isRepo: false, hasCommits: false }));
    await act(async () => actions.openProject({ path: "/code/app" }));
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-confirm="local"]')!.click());
    await flush();
    expect(publishing()).toBeNull();
    expect(mocks.toast).not.toHaveBeenCalled();

    mocks.projects = [];
    await act(async () => actions.openProject({ path: "/code/other" }));
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-confirm="publish"]')!.click());
    await flush();
    expect(publishing()).toBe("/code/other");
  });
});
