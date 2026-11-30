import { beforeEach, expect, it, vi } from "vitest";
import { probePushDestination } from "../first-push";

const git = vi.hoisted(() => vi.fn());
const repositoryDefaultBranch = vi.hoisted(() => vi.fn());
vi.mock("../git-exec", async importOriginal => ({
  ...await importOriginal<typeof import("../git-exec")>(),
  runGit: git,
}));
vi.mock("../github", async importOriginal => ({
  ...await importOriginal<typeof import("../github")>(),
  repositoryDefaultBranch,
}));

const url = "https://github.com/example/empty.git";
beforeEach(() => {
  vi.clearAllMocks();
  repositoryDefaultBranch.mockResolvedValue("trunk");
  git.mockImplementation(async (_cwd, [command]: string[]) => ({
    stdout: command === "remote" ? url : "",
  }));
});

it("uses the Local GitHub repository's default for an unborn destination", async () => {
  await expect(probePushDestination("/worktree", "origin")).resolves.toEqual({ url, empty: true, branch: "trunk" });
  expect(repositoryDefaultBranch).toHaveBeenCalledExactlyOnceWith({ owner: "example", repo: "empty" });
});

it("uses existing tracking refs without calling GitHub or ls-remote", async () => {
  git.mockImplementation(async (_cwd, [command]: string[]) => ({
    stdout: command === "remote" ? url : "existing-ref",
  }));
  await expect(probePushDestination("/worktree", "origin", { localRefsFirst: true })).resolves.toEqual({ url, empty: false, branch: null });
  expect(git.mock.calls.map(([, args]) => args[0])).toEqual(["remote", "for-each-ref", "remote"]);
  expect(repositoryDefaultBranch).not.toHaveBeenCalled();
});
