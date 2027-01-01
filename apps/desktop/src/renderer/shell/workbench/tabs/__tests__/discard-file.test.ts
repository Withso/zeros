import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitService } from "../../../../../../../cloud-worker/src/workspace/git";
import { repositoryFixture } from "../../../../../../../cloud-worker/src/workspace/__tests__/repository-fixture";
import { parsePorcelainZ } from "../../../../../engine/git/porcelain";
import { beforeEach, describe, expect, it, vi } from "vitest";

const gitMocks = vi.hoisted(() => ({
  forgetEditorDraft: vi.fn(() => true),
  gitStatus: vi.fn(),
  gitClean: vi.fn(),
  gitUnstage: vi.fn(),
  gitDiscard: vi.fn(),
}));

vi.mock("../code-editor/draft-journal", () => ({ forgetEditorDraft: gitMocks.forgetEditorDraft, editorDraftStamp: () => 42 }));
vi.mock("@/renderer/platform/git", () => gitMocks);

import type { StatusResult } from "@/renderer/platform/git";
import { discardPath, planDiscard } from "../discard-file";

function status(overrides: Partial<StatusResult> = {}): StatusResult {
  return {
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    conflictState: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  gitMocks.gitClean.mockResolvedValue({ removed: [] });
  gitMocks.gitUnstage.mockResolvedValue(undefined);
  gitMocks.gitDiscard.mockResolvedValue(undefined);
});

describe("planDiscard", () => {
  it("cleans an untracked file and closes its path", () => {
    expect(
      planDiscard(status({ untracked: ["scratch.txt"] }), "scratch.txt"),
    ).toEqual({
      operation: "clean",
      outcome: "removed",
      isNewFile: true,
    });
  });

  it("unstages then cleans staged-new and intent-to-add paths", () => {
    for (const side of ["staged", "unstaged"] as const) {
      expect(
        planDiscard(
          status({ [side]: [{ path: "new.ts", status: "added" }] }),
          "new.ts",
        ),
      ).toEqual({
        operation: "unstage-clean",
        outcome: "removed",
        isNewFile: true,
      });
    }
  });

  it("reverts a tracked modification and keeps the path open", () => {
    expect(
      planDiscard(
        status({ unstaged: [{ path: "tracked.ts", status: "modified" }] }),
        "tracked.ts",
      ),
    ).toEqual({
      operation: "discard",
      outcome: "reverted",
      isNewFile: false,
    });
  });

  it("restores a staged deletion even when the recreated path also appears untracked", () => {
    const recreated = status({ staged: [{ path: "file.ts", status: "deleted" }], untracked: ["file.ts"] });
    expect(planDiscard(recreated, "file.ts")).toEqual({
      operation: "discard", outcome: "reverted", isNewFile: false,
    });
  });

  it("closes a rename destination because revert restores the old path", () => {
    expect(
      planDiscard(
        status({
          staged: [
            { path: "new-name.ts", oldPath: "old-name.ts", status: "renamed" },
          ],
        }),
        "new-name.ts",
      ),
    ).toEqual({
      operation: "discard",
      outcome: "removed",
      isNewFile: false,
      restorePaths: ["old-name.ts", "new-name.ts"],
    });
  });

  it("defaults a just-cleaned/raced tracked path to a harmless revert", () => {
    expect(planDiscard(status(), "tracked.ts")).toEqual({
      operation: "discard",
      outcome: "reverted",
      isNewFile: false,
    });
  });

  it("discards a Local staged addition in one operation even without a dialog hint", async () => {
    gitMocks.gitStatus.mockResolvedValue(status({ staged: [{ path: "new.ts", status: "added" }] }));
    await expect(discardPath("workspace", "new.ts", { cwd: "/repo" })).resolves.toBe("removed");
    expect(gitMocks.gitDiscard).toHaveBeenCalledExactlyOnceWith({ workspaceId: "workspace", paths: ["new.ts"] });
    expect(gitMocks.gitUnstage).not.toHaveBeenCalled();
    expect(gitMocks.gitClean).not.toHaveBeenCalled();
  });

  it("unstages then cleans a confirmed Cloud addition for older workers", async () => {
    gitMocks.gitStatus.mockResolvedValue(
      status({ staged: [{ path: "new.ts", status: "added" }] }),
    );

    await expect(discardPath("workspace", "new.ts", { cwd: "cloud://organization/a", expectedNew: true })).resolves.toBe("removed");
    expect(gitMocks.gitStatus).toHaveBeenCalledWith("workspace", {
      includeTracking: false,
    });
    expect(gitMocks.gitUnstage).toHaveBeenCalledWith({
      workspaceId: "workspace",
      paths: ["new.ts"],
    });
    expect(gitMocks.gitClean).toHaveBeenCalledWith({
      workspaceId: "workspace",
      paths: ["new.ts"],
    });
    expect(gitMocks.gitDiscard).not.toHaveBeenCalled();
    expect(gitMocks.gitUnstage.mock.invocationCallOrder[0]).toBeLessThan(
      gitMocks.gitClean.mock.invocationCallOrder[0],
    );
  });

  it.each(["deleted", "replaced by a folder"])("finishes Cloud discard after unstaging an addition already %s", async kind => {
    const { root, git, scope } = await repositoryFixture();
    const worker = new GitService(scope);
    const cwd = scope.key;
    const path = join(root, "n");
    writeFileSync(path, "staged");
    await git("add", "n");
    rmSync(path);
    if (kind === "replaced by a folder") {
      mkdirSync(path);
      writeFileSync(join(path, "x"), "keep");
    }
    gitMocks.gitStatus.mockResolvedValueOnce(await worker.handle("git.status", { includeTracking: false }));
    gitMocks.gitUnstage.mockImplementationOnce(args => worker.handle("git.unstage", args));
    gitMocks.gitClean.mockImplementation(args => worker.handle("git.clean", { ...args, confirm: true }));

    await expect(discardPath(scope.workspace.id, "n", { cwd, expectedNew: true })).resolves.toBe("removed");
    expect(gitMocks.gitClean).not.toHaveBeenCalled();
    expect(gitMocks.forgetEditorDraft).toHaveBeenCalledExactlyOnceWith(cwd, "n", 42);
    expect(await git("ls-files", "--", "n")).toBe("");
    if (kind === "deleted") expect(existsSync(path)).toBe(false);
    else expect(readFileSync(join(path, "x"), "utf8")).toBe("keep");
  });

  it("keeps the draft when an older cloud worker leaves the change staged", async () => {
    const staged = status({ staged: [{ path: "file.ts", status: "modified" }] });
    const options = { cwd: "cloud://organization/a" };
    gitMocks.gitStatus.mockResolvedValue(staged);
    await expect(discardPath("workspace", "file.ts", options)).rejects.toThrow(/staged/i);
    expect(gitMocks.forgetEditorDraft).not.toHaveBeenCalled();

    gitMocks.gitStatus.mockResolvedValueOnce(staged).mockResolvedValueOnce(status());
    await expect(discardPath("workspace", "file.ts", options)).resolves.toBe("reverted");
    expect(gitMocks.forgetEditorDraft).toHaveBeenCalledExactlyOnceWith(options.cwd, "file.ts", 42);
  });

  it("passes a refused cloud rename back to the editor without retiring either draft", async () => {
    gitMocks.gitStatus.mockResolvedValueOnce(status({
      staged: [{ path: "new.ts", oldPath: "old.ts", status: "renamed" }],
      untracked: ["old.ts"],
    }));
    const refusal = new Error("Discarding could delete other files.");
    gitMocks.gitDiscard.mockRejectedValueOnce(refusal);
    await expect(discardPath("workspace", "new.ts", { cwd: "cloud://organization/a" })).rejects.toBe(refusal);
    expect(gitMocks.forgetEditorDraft).not.toHaveBeenCalled();
  });

  it("restores both sides of a real staged rename", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "discard-rename-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    try {
      git("init", "-q");
      writeFileSync(join(cwd, "old.ts"), "original");
      git("add", "old.ts");
      git("-c", "user.name=Test", "-c", "user.email=fixture", "commit", "-qm", "initial");
      git("mv", "old.ts", "new.ts");
      gitMocks.gitStatus.mockImplementationOnce(async (_, { paths }) => status({
        staged: parsePorcelainZ(git("status", "--porcelain", "-z", "--", ...paths ?? [])).map(row => ({
          path: row.path, oldPath: row.oldPath, status: row.x === "R" ? "renamed" : "added",
        })),
      }));
      gitMocks.gitDiscard.mockImplementationOnce(async ({ paths }) => git("restore", "--source=HEAD", "--staged", "--worktree", "--", ...paths));
      await expect(discardPath("workspace", "new.ts", { cwd, expectedNew: false })).resolves.toBe("removed");
      expect(readFileSync(join(cwd, "old.ts"), "utf8")).toBe("original");
      expect(existsSync(join(cwd, "new.ts"))).toBe(false);
      expect(git("status", "--porcelain")).toBe("");
      expect(gitMocks.forgetEditorDraft.mock.calls).toEqual([[cwd, "old.ts", 42], [cwd, "new.ts", 42]]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("coalesces simultaneous discard confirmations for the same path", async () => {
    let resolveStatus!: (value: StatusResult) => void;
    gitMocks.gitStatus.mockReturnValue(
      new Promise<StatusResult>((resolve) => {
        resolveStatus = resolve;
      }),
    );

    const first = discardPath("workspace", "scratch.txt", { cwd: "/repo" });
    const second = discardPath("workspace", "scratch.txt", { cwd: "/repo" });
    resolveStatus(status({ untracked: ["scratch.txt"] }));

    await expect(Promise.all([first, second])).resolves.toEqual([
      "removed",
      "removed",
    ]);
    expect(gitMocks.gitStatus).toHaveBeenCalledTimes(1);
    expect(gitMocks.gitClean).toHaveBeenCalledTimes(1);
  });

  it("refuses to delete a path that was confirmed as a tracked revert", async () => {
    gitMocks.gitStatus.mockResolvedValue(
      status({ untracked: ["changed-while-dialog-was-open.txt"] }),
    );

    await expect(
      discardPath("workspace", "changed-while-dialog-was-open.txt", {
        cwd: "/repo",
        expectedNew: false,
      }),
    ).rejects.toThrow(/changed since the confirmation opened/i);
    expect(gitMocks.gitClean).not.toHaveBeenCalled();
    expect(gitMocks.gitDiscard).not.toHaveBeenCalled();
  });
});
