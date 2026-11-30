import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";
import { useFirstPush } from "../use-first-push";

const git = vi.hoisted(() => ({
  gitStatus: vi.fn(), gitDiff: vi.fn(), gitStage: vi.fn(), gitCommit: vi.fn(), gitPush: vi.fn(),
}));
vi.mock("../../../platform/git", () => git);
vi.mock("../../../state/use-cached-read", () => ({
  useCachedRead: () => ({ data: { branch: "trunk", committed: false } }),
}));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../../use-git-refresh-key", () => ({ useGitRefreshKey: () => 0, triggerGitRefresh: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

it("leaves the only indexed copy of a staged-then-deleted file alone while publishing other work", async () => {
  const workspace = { id: "workspace", path: "/worktree" } as Workspace;
  git.gitStatus.mockResolvedValue({
    firstPush: { branch: "trunk", committed: false },
    staged: [{ path: "staged.txt", status: "added" }],
    unstaged: [{ path: "staged.txt", status: "deleted" }],
    untracked: ["new.txt"],
    conflicted: [],
  });
  git.gitDiff.mockResolvedValue({ files: [{ path: "new.txt", status: "added" }] });
  let push!: () => Promise<void>;
  function Probe() {
    push = useFirstPush(workspace, true).push;
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  await push();
  expect(git.gitStage).toHaveBeenCalledExactlyOnceWith({ workspaceId: workspace.id, paths: ["new.txt"] });
  expect(git.gitCommit).toHaveBeenCalledWith(expect.objectContaining({ files: ["new.txt"] }));
  expect(git.gitPush).toHaveBeenCalledWith({ workspaceId: workspace.id, firstCommitTo: "trunk" });
});
