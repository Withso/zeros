// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace, WorkspaceRepository } from "../../platform/git";
import { SidebarWorkspaceHoverCard } from "../sidebar-workspace-hover-card";

const mocks = vi.hoisted(() => ({
  checkedOutBranch: vi.fn(),
  cloudStatus: vi.fn(),
  availability: vi.fn(),
}));

vi.mock("../conversation/workspace-branch-label", () => ({
  useCheckedOutBranch: mocks.checkedOutBranch,
}));
vi.mock("../sidebar-cloud-mark", () => ({
  useCloudWorkspaceStatus: mocks.cloudStatus,
}));
vi.mock("../../state/workbench-availability", () => ({
  useWorkbenchAvailability: mocks.availability,
}));
vi.mock("../../features/team/organization-capabilities", () => ({ localWorkShowsEverywhere: () => false }));
vi.mock("../../features/agent/format-age", () => ({ formatCompactAge: () => null }));
vi.mock("../../features/agent/sessions-hooks", () => ({ useOptionalAgentSessions: () => null }));
vi.mock("../../features/agent/sessions-store", () => ({
  useSessionsStore: (selector: (state: { sessions: Record<string, never> }) => unknown) => selector({ sessions: {} }),
  useAnyChatWorking: () => false,
}));
vi.mock("../../features/repositories/use-repository-remote", () => ({ useRepositoryRemote: () => ({ remoteUrl: null }) }));
vi.mock("../../state/local-main-workspace", () => ({ isLocalMainWorkspace: () => false }));
vi.mock("../../state/store", () => ({ useWorkspaceStore: (selector: (state: { chats: never[] }) => unknown) => selector({ chats: [] }) }));
vi.mock("../pr/pr-island-state-store", () => ({ usePrIslandKind: () => null }));
vi.mock("../pr/pr-url-match", () => ({ parsePrUrl: () => null }));
vi.mock("../pr/github-url", () => ({ isGithubDotComRemote: () => false }));
vi.mock("../pr/use-send-to-active-chat", () => ({ useSendToChat: () => () => false }));
vi.mock("../pr/use-workspace-has-changes", () => ({ useWorkspaceHasChanges: () => false }));
vi.mock("../sidebar-workspace-preview", () => ({
  sidebarPreviewChat: () => null,
  sidebarPreviewText: () => "",
  sidebarWorkspaceDisplayId: () => "w-1",
}));
vi.mock("../workspace-glyph", () => ({ workspacePrTone: () => null }));
vi.mock("../workspace-tabs", () => ({ workspaceLabel: (workspace: Workspace) => workspace.id }));
vi.mock("../../shared/lib/workspace-card-action", () => ({ resolveCardActionKind: () => "open" }));

const cloudPath = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const multiRepoCloud = {
  ...workspace("cloud-project", cloudPath, "zeros/w-4", "org-1"),
  repositories: [
    { repository: "example/first", folder: "first", target: `${cloudPath}/first`, branch: "zeros/w-4", baseBranch: "main", prNumber: null, prState: null, prUrl: null },
    { repository: "example/second", folder: "second", target: `${cloudPath}/second`, branch: "main", baseBranch: "main", prNumber: null, prState: null, prUrl: null },
  ] as WorkspaceRepository[],
} as Workspace;
const cloudStatuses = new Map<string, string>();
const connections = new Map<string, string>();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function workspace(id: string, path: string, branch: string, organizationId: string | null): Workspace {
  return {
    id,
    path,
    branch,
    baseBranch: "main",
    organizationId,
    repoRoot: path,
    repoSlug: "fixture-repo",
    status: "in-progress",
    createdAt: 1,
    archivedAt: null,
    stashRef: null,
    prState: null,
    prNumber: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: null,
    present: true,
  } as Workspace;
}

function renderCard(target: Workspace) {
  return createElement(SidebarWorkspaceHoverCard, {
    workspace: target,
    project: null,
    chatIds: [],
    changeLines: { additions: 0, deletions: 0 },
    onSelect: () => {},
    onArchive: () => {},
    onMenuOpenChange: () => {},
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.checkedOutBranch.mockReset().mockImplementation((_folder: string, _id: string, active: boolean) =>
    active ? { data: `live-${_id}` } : undefined);
  mocks.cloudStatus.mockImplementation((folder: string | null) => folder ? cloudStatuses.get(folder) ?? null : null);
  mocks.availability.mockImplementation((folder: string) => ({
    availability: { connection: connections.get(folder) ?? "connected" },
  }));
  cloudStatuses.clear();
  connections.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function show(target: Workspace) {
  await act(async () => root.render(renderCard(target)));
}

describe("sidebar workspace hover branch", () => {
  it.each([
    ["Personal Local", workspace("personal-w1", "/fixture/personal", "zeros/w-1", null)],
    ["historical organization-owned Local", workspace("org-w1", "/fixture/org-local", "zeros/w-2", "org-1")],
    ["running organization Cloud", workspace(cloudPath, cloudPath, "zeros/w-3", "org-1")],
    ["running organization Cloud with several repositories", multiRepoCloud],
  ])("prefers the live checkout for %s", async (_placement, target) => {
    if (target.path === cloudPath) cloudStatuses.set(cloudPath, "ready");
    await show(target);

    const branchTarget = target.repositories?.[0]?.target ?? target.id;
    expect(host.textContent).toContain(`live-${branchTarget}`);
    expect(host.textContent).not.toContain(target.branch);
    expect(mocks.checkedOutBranch).toHaveBeenCalledWith(target.path, branchTarget, true);
  });

  it.each([
    ["Local", workspace("personal-detached", "/fixture/personal-detached", "zeros/w-detached", null)],
    ["Cloud", workspace(cloudPath, cloudPath, "zeros/w-detached", "org-1")],
  ])("shows Detached HEAD from the live checkout for %s", async (_placement, target) => {
    if (target.path === cloudPath) cloudStatuses.set(cloudPath, "ready");
    mocks.checkedOutBranch.mockReturnValue({ data: null });
    await show(target);

    expect(host.textContent).toContain("Detached HEAD");
    expect(host.textContent).not.toContain(target.branch);
  });

  it.each([
    ["stopped", "stopped", "connected"],
    ["disconnected", "ready", "disconnected"],
  ])("keeps Cloud's catalog branch when the workspace is %s", async (_case, status, connection) => {
    const target = workspace(cloudPath, cloudPath, "zeros/w-cloud", "org-1");
    cloudStatuses.set(cloudPath, status);
    connections.set(cloudPath, connection);
    mocks.checkedOutBranch.mockReturnValue({ data: "cached-live-cloud-branch" });
    await show(target);

    expect(host.textContent).toContain("zeros/w-cloud");
    expect(host.textContent).not.toContain("cached-live-cloud-branch");
    expect(mocks.checkedOutBranch).toHaveBeenCalledWith(cloudPath, cloudPath, false);
  });

  it("re-keys the branch when the hover moves between owners and placements", async () => {
    const personal = workspace("personal-owner", "/fixture/personal-switch", "zeros/personal", null);
    const organization = workspace("organization-owner", "/fixture/organization-switch", "zeros/organization", "org-1");
    cloudStatuses.set(cloudPath, "busy");
    const cloud = workspace(cloudPath, cloudPath, "zeros/cloud", "org-1");

    for (const target of [personal, organization, cloud, personal]) {
      await show(target);
      const branchTarget = target.repositories?.[0]?.target ?? target.id;
      expect(host.textContent).toContain(`live-${branchTarget}`);
      expect(host.textContent).not.toContain(target.branch);
    }
  });
});
