import { describe, expect, it } from "vitest";
import { plainGitFailure } from "../plain-git-failure";

const gitError = (message: string, extra: Record<string, unknown> = {}) => ({ name: "GitError", code: "GIT_FAILED", message, ...extra });

describe("plain-language Git failures", () => {
  it("uses the engine's own remediation and keeps the raw text as detail", () => {
    const failure = plainGitFailure(gitError("restore ws_8f3a failed: lock held", { remediation: "Wait for the current workspace operation to finish." }), "Couldn't restore the workspace.");
    expect(failure.summary).toBe("Wait for the current workspace operation to finish.");
    expect(failure.detail).toContain("restore ws_8f3a failed");
    expect(failure.known).toBe(true);
  });

  it("says what went wrong and what to do for common Git failures", () => {
    const cases: Array<[unknown, RegExp]> = [
      [gitError("fatal: not a git repository (or any of the parent directories): .git"), /no longer a Git repository/],
      [gitError("git status failed", { context: { stderr: "fatal: gitfile does not point to a valid repository: /r/ws/.git" } }), /no longer a Git repository/],
      [new Error("fatal: Unable to create '/r/.git/index.lock': File exists."), /Another Git process.*refresh/i],
      [new Error("spawn git ENOENT"), /Git isn't available/],
      [new Error("ENOENT: no such file or directory, chdir '/Users/a/ws_1'"), /folder can't be found/],
      [new Error("fatal: unable to access 'https://github.com/a/b/': Operation timed out"), /took too long.*Refresh/],
      [new Error("EACCES: permission denied, open '/r/.git/HEAD'"), /permission/],
      [gitError("fatal: detected dubious ownership in repository at '/r'"), /safe\.directory/],
      [new Error("Request timeout: engine disconnected"), /lost its connection.*Restart/],
    ];
    for (const [error, summary] of cases) {
      const failure = plainGitFailure(error, "fallback");
      expect(failure.summary).toMatch(summary);
      expect(failure.known).toBe(true);
    }
  });

  it("does not read names or other failures as a known one", () => {
    // A branch name is not a timeout, and a deleted file is not a missing workspace.
    expect(plainGitFailure(gitError('Restore branch "fix/timeout-retry" disappeared'), "fallback").summary)
      .toBe('Restore branch "fix/timeout-retry" disappeared');
    expect(plainGitFailure(new Error("ENOENT: no such file or directory, unlink '/ws/src/a.ts'"), "Refresh the changes, then try again.").summary)
      .toBe("Refresh the changes, then try again.");
  });

  it("keeps engine and cloud messages that already read as a sentence", () => {
    expect(plainGitFailure(new Error("The cloud workspace operation is still running. Its status will update when it finishes."), "fallback").summary)
      .toBe("The cloud workspace operation is still running. Its status will update when it finishes.");
    expect(plainGitFailure(new Error("not connected to the Zeros engine yet — try again in a moment"), "fallback").summary)
      .toBe("not connected to the Zeros engine yet — try again in a moment");
  });

  it("never shows raw command, path or program text as the sentence", () => {
    for (const raw of [
      "git worktree add -b zeros/foo /Users/a/ws origin/main failed",
      "git worktree add failed with exit 128",
      "Command failed: git status",
      "Cannot read properties of undefined (reading 'path')",
      "Bridge not connected",
      "could not find a free path near /Users/a/zeros/worktrees/topic",
    ]) expect(plainGitFailure(new Error(raw), "fallback").summary).toBe("fallback");
  });

  it("explains engine error codes and the managed Git policy probe", () => {
    expect(plainGitFailure({ name: "GitError", code: "NOT_A_REPO", message: "x" }, "f").summary).toMatch(/no longer a Git repository/);
    expect(plainGitFailure({ name: "GitError", code: "WORKTREE_MISSING", message: "x" }, "f").summary).toMatch(/can't be found/);
    expect(plainGitFailure({ name: "GitError", code: "WORKTREE_MISSING", message: "missing at /home/user/a/b" }, "f", { cloud: true }).summary).toBe("f");
    expect(plainGitFailure(new Error("Managed Git policy_config failed (dubious_ownership)."), "f").summary).toMatch(/safe\.directory/);
    expect(plainGitFailure(new Error("Managed Git policy_config failed (not_a_repository)."), "f").summary).toMatch(/no longer a Git repository/);
  });

  it("does not give a cloud workspace advice about this Mac", () => {
    const cloud = plainGitFailure(gitError("fatal: detected dubious ownership in repository at '/home/user/r'"), "Refresh to try again.", { cloud: true });
    expect(cloud.summary).toBe("Refresh to try again.");
    expect(plainGitFailure(new Error("fatal: not a git repository"), "f", { cloud: true }).summary).toMatch(/no longer a Git repository/);
  });

  it("falls back to the caller's sentence for raw or id-bearing failures, never raw objects", () => {
    const failure = plainGitFailure(gitError("weird: ws_123 exploded"), "Couldn't read this workspace's changes. Refresh to try again.");
    expect(failure.summary).toBe("Couldn't read this workspace's changes. Refresh to try again.");
    expect(failure.detail).toBe("weird: ws_123 exploded");
    expect(failure.known).toBe(false);
    expect(plainGitFailure(gitError("fatal: bad object HEAD\nerror: something"), "f").summary).toBe("f");
    expect(plainGitFailure({ code: "X" }, "f").detail).not.toContain("[object Object]");
  });

  it("keeps credentials out of the details and prefers the engine's redacted stderr", () => {
    const failure = plainGitFailure(gitError("git fetch failed", {
      causeMessage: "Command failed: git fetch https://user:secret-token@github.com/a/b.git",
      context: { stderr: "fatal: could not read from https://***@github.com/a/b.git" },
    }), "f");
    expect(failure.detail).not.toContain("secret-token");
    expect(failure.detail).toContain("could not read");
    expect(plainGitFailure(new Error("fatal: https://x-access-token:ghs_abc@github.com/a/b: denied"), "f").detail).not.toContain("ghs_abc");
  });
});
