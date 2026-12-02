import { describe, expect, it } from "vitest";
import { cloudSourceBaseBranch } from "../cloud-create";
import { computerBranchBase, computerPrBase } from "../cloud-computer-source";

// A picked source is continued under its own name from origin/<branch>: only a plain branch name works.
describe("cloud creation source", () => {
  it("sends a picked remote branch as its plain name", () => {
    expect(cloudSourceBaseBranch(computerBranchBase("feature/ui"))).toEqual({ baseBranch: "feature/ui", targetBranch: null, reason: null });
  });
  it("strips any remote tracking namespace", () => {
    expect(cloudSourceBaseBranch({ kind: "branch", branch: "refs/remotes/origin/feature/ui", source: "github", label: "feature/ui" }))
      .toEqual({ baseBranch: "feature/ui", targetBranch: null, reason: null });
  });
  it("continues a pull request's head branch and targets its base branch", () => {
    const base = computerPrBase({ number: 42, title: "Fix", url: "https://github.com/example/project/pull/42", headBranch: "fix/login", baseBranch: "release" });
    expect(base).toMatchObject({ kind: "pr", prNumber: 42, targetBranch: "release" });
    expect(cloudSourceBaseBranch(base)).toEqual({ baseBranch: "fix/login", targetBranch: "release", reason: null });
  });
  it("refuses a pull request whose base can't be a cloud target rather than targeting the default", () => {
    const base = computerPrBase({ number: 43, title: "Fix", url: "https://github.com/example/project/pull/43", headBranch: "fix/login", baseBranch: "réléase" });
    const result = cloudSourceBaseBranch(base);
    expect(result).toMatchObject({ baseBranch: null, targetBranch: null });
    expect(result.reason).toContain("base branch");
    // A project starts a new branch from the head and never sends the base, so that base doesn't matter there.
    expect(cloudSourceBaseBranch(base, { target: false })).toEqual({ baseBranch: "fix/login", targetBranch: null, reason: null });
  });
  it("leaves the default to the server when nothing is picked", () => {
    expect(cloudSourceBaseBranch(null)).toEqual({ baseBranch: null, targetBranch: null, reason: null });
  });
  it("requires an explicit remote source for a local-only selection", () => {
    const result = cloudSourceBaseBranch({ kind: "branch", branch: "refs/heads/private", source: "local", label: "private" });
    expect(result.baseBranch).toBeNull();
    expect(result.reason).toContain("Push local-only work");
  });
  it("refuses a ref the worker cannot switch to", () => {
    const result = cloudSourceBaseBranch({ kind: "pr", branch: "refs/pull/7/head", source: "github", label: "#7", prNumber: 7 });
    expect(result.baseBranch).toBeNull();
    expect(result.reason).not.toBeNull();
  });
});
