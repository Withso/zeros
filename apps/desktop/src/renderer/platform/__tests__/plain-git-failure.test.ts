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
      [new Error("fatal: Unable to create '/r/.git/index.lock': File exists."), /Another Git process.*refresh/i],
      [new Error("spawn git ENOENT"), /Git isn't available/],
      [new Error("ENOENT: no such file or directory, chdir '/Users/a/ws_1'"), /folder can't be found/],
      [new Error("Request timeout: WORKSPACE_REQUEST"), /took too long.*Refresh/],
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

  it("falls back to the caller's sentence for unknown failures, never raw objects", () => {
    const failure = plainGitFailure(gitError("weird: ws_123 exploded"), "Couldn't read this workspace's changes. Refresh to try again.");
    expect(failure.summary).toBe("Couldn't read this workspace's changes. Refresh to try again.");
    expect(failure.detail).toBe("weird: ws_123 exploded");
    expect(failure.known).toBe(false);
    expect(plainGitFailure({ code: "X" }, "f").detail).not.toContain("[object Object]");
    expect(plainGitFailure(new Error("boom"), "f").detail).toBe("boom");
  });
});
