import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";
import { useFirstPush } from "../use-first-push";

const git = vi.hoisted(() => ({
  gitStatus: vi.fn(), gitDiff: vi.fn(), gitStage: vi.fn(), gitCommit: vi.fn(), gitPush: vi.fn(),
  gitRebase: vi.fn(), gitErrorDescription: (error: Error) => error.message,
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("../../../platform/git", () => git);
vi.mock("../../../state/use-cached-read", () => ({
  useCachedRead: () => ({ data: { branch: "trunk", committed: false } }),
}));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast }));
vi.mock("../../use-git-refresh-key", () => ({ useGitRefreshKey: () => 0, triggerGitRefresh: vi.fn() }));
vi.mock("../../git-status-reads", () => ({ changeCountsForGeneration: vi.fn() }));
vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));
const agent = vi.hoisted(() => ({ working: false }));
vi.mock("../use-agent-working", () => ({ useWorkspaceAgentWorking: () => agent.working, AGENT_WORKING_REASON: "Agent is working" }));

beforeEach(() => {
  vi.resetAllMocks();
  agent.working = false;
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

it("offers an explicit rebase after another workspace publishes first", async () => {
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
