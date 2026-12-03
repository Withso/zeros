import { describe, expect, it, vi } from "vitest";
import { recordWorkerPullRequest } from "./github-worker-pr.js";

const input = { workspaceId: "w", userId: "u", owner: "Old-Owner", name: "project" };
function deps(repository = "old-owner/project", result: unknown = { number: 7 }) {
  return { context: vi.fn(async () => ({ repository })), execute: vi.fn(async () => ({ result })) };
}

describe("recording the PR a worker's agent created", () => {
  it("runs the control plane's own lookup for the workspace's branch", async () => {
    const d = deps();
    await expect(recordWorkerPullRequest(d, input)).resolves.toEqual({ prNumber: 7 });
    expect(d.execute).toHaveBeenCalledExactlyOnceWith("w", "u", { op: "gh.prSync", params: {} });
  });

  it("records the lookup's choice, whichever number was reported, when two PRs share the head", async () => {
    await expect(recordWorkerPullRequest(deps("old-owner/project", { number: 8 }), input)).resolves.toEqual({ prNumber: 8 });
  });

  it("names a later repository by its configured name", async () => {
    const d = deps();
    await recordWorkerPullRequest(d, { ...input, repository: "old-owner/project" });
    expect(d.context).toHaveBeenCalledWith("w", "u", "old-owner/project");
    expect(d.execute.mock.calls[0]![2]).toMatchObject({ repository: "old-owner/project" });
  });

  it("refuses another repository's report before any GitHub request", async () => {
    const d = deps("someone/else");
    await expect(recordWorkerPullRequest(d, input)).rejects.toMatchObject({ status: 409, code: "github_pr_identity_changed" });
    expect(d.execute).not.toHaveBeenCalled();
  });
});
