// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";
import { useFirstPush } from "../use-first-push";

const git = vi.hoisted(() => ({
  gitStatus: vi.fn(), gitDiff: vi.fn(), gitStage: vi.fn(), gitCommit: vi.fn(), gitPush: vi.fn(),
  gitLog: vi.fn(),
  gitRebase: vi.fn(), gitErrorDescription: (error: Error) => error.message,
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const refresh = vi.hoisted(() => ({ generation: 0, counts: vi.fn(), read: vi.fn() }));
vi.mock("../../../platform/git", () => git);
vi.mock("../../../state/use-cached-read", () => ({
  useCachedRead: () => ({ data: { branch: "trunk", committed: false }, refresh: refresh.read }),
}));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast }));
vi.mock("../../use-git-refresh-key", () => ({ useGitRefreshKey: () => refresh.generation, triggerGitRefresh: vi.fn() }));
vi.mock("../../git-status-reads", () => ({ changeCountsForGeneration: refresh.counts }));
vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));
vi.mock("../../../features/settings/use-open-github-settings", () => ({ useOpenGithubSettings: () => () => {} }));
const agent = vi.hoisted(() => ({ working: false }));
vi.mock("../use-agent-working", () => ({ useWorkspaceAgentWorking: () => agent.working, AGENT_WORKING_REASON: "Agent is working" }));

beforeEach(() => {
  vi.resetAllMocks();
  agent.working = false;
  refresh.generation = 0;
  refresh.counts.mockResolvedValue({ all: 0, uncommitted: 0 });
  git.gitLog.mockResolvedValue([]);
});

const workspace = { id: "workspace", path: "/worktree" } as Workspace;
function renderFirstPush() {
  let firstPush!: ReturnType<typeof useFirstPush>;
  function Probe() {
    firstPush = useFirstPush(workspace, true);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return firstPush;
}

it("leaves the only indexed copy of a staged-then-deleted file alone while publishing other work", async () => {
  git.gitStatus.mockResolvedValue({
    firstPush: { branch: "trunk", committed: false },
    staged: [{ path: "staged.txt", status: "added" }],
    unstaged: [{ path: "staged.txt", status: "deleted" }],
    untracked: ["new.txt"],
    conflicted: [],
  });
  git.gitDiff.mockResolvedValue({ files: [{ path: "new.txt", status: "added" }] });
  const { push } = renderFirstPush();
  await push();
  expect(git.gitCommit).not.toHaveBeenCalled();
  expect(git.gitPush).not.toHaveBeenCalled();
  await push(1);
  expect(git.gitStage).toHaveBeenCalledExactlyOnceWith({ workspaceId: workspace.id, paths: ["new.txt"] });
  expect(git.gitCommit).toHaveBeenCalledWith(expect.objectContaining({ files: ["new.txt"] }));
  expect(git.gitPush).toHaveBeenCalledWith({ workspaceId: workspace.id, firstCommitTo: "trunk" });
});

it("blocks first publication during an agent turn", async () => {
  agent.working = true;
  const firstPush = renderFirstPush();
  expect(firstPush.disabledReason).toBe("Agent is working");
  await firstPush.push();
  expect(git.gitStatus).not.toHaveBeenCalled();
  expect(git.gitPush).not.toHaveBeenCalled();
});

it("refreshes first-push eligibility after a manual commit without re-probing on file refreshes", async () => {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  function Probe() {
    useFirstPush(workspace, true);
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    expect(refresh.read).not.toHaveBeenCalled();
    git.gitLog.mockResolvedValue([{ sha: "first" }]);
    refresh.generation++;
    await act(async () => root.render(createElement(Probe)));
    expect(refresh.read).toHaveBeenCalledTimes(1);
    refresh.generation++;
    await act(async () => root.render(createElement(Probe)));
    expect(refresh.read).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    delete env.IS_REACT_ACT_ENVIRONMENT;
  }
});

it("commits both paths of one confirmed staged rename", async () => {
  const rename = { path: "new.txt", oldPath: "old.txt", status: "renamed" };
  git.gitStatus.mockResolvedValue({
    firstPush: { branch: "trunk", committed: true }, staged: [rename],
    unstaged: [], untracked: [], conflicted: [],
  });
  git.gitDiff.mockResolvedValue({ files: [rename] });
  await renderFirstPush().push(1);
  expect(git.gitStage).toHaveBeenCalledWith({ workspaceId: workspace.id, paths: ["new.txt"] });
  expect(git.gitCommit).toHaveBeenCalledWith(expect.objectContaining({ files: ["new.txt", "old.txt"] }));
  expect(git.gitPush).toHaveBeenCalledTimes(1);
});

it("offers an explicit rebase after another workspace publishes first", async () => {
  git.gitLog.mockResolvedValue([{ sha: "draft" }]);
  git.gitStatus.mockResolvedValue({ firstPush: null });
  git.gitPush.mockRejectedValue(Object.assign(new Error("Another push created trunk."), { code: "FIRST_PUSH_RACE" }));
  git.gitRebase.mockResolvedValue({ conflicts: [] });
  await renderFirstPush().push();
  const [title, details] = toast.error.mock.calls[0]!;
  expect(title).toBe("Someone else pushed first");
  expect(details.action.label).toBe("Rebase onto origin/trunk");
  expect(git.gitRebase).not.toHaveBeenCalled();
  await details.action.onClick();
  expect(git.gitRebase).toHaveBeenCalledExactlyOnceWith({ workspaceId: workspace.id, ontoBranch: "origin/trunk", autoStash: true });
});

it("keeps an unborn checkout's pending files intact and explains how to rebase", async () => {
  git.gitStatus.mockResolvedValue({ firstPush: null, untracked: ["draft.txt"] });
  git.gitPush.mockRejectedValue(Object.assign(new Error("Another push created trunk."), { code: "FIRST_PUSH_RACE" }));
  await renderFirstPush().push(1);
  expect(git.gitCommit).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith("Someone else pushed first", expect.objectContaining({
    description: expect.stringMatching(/commit.*rebase onto origin\/trunk/i),
  }));
  expect(toast.error.mock.calls[0]?.[1].action).toBeUndefined();
});
