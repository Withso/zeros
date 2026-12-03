import { describe, expect, it, vi } from "vitest";
import { recordWorkerPullRequest } from "./github-worker-pr.js";

const input = { workspaceId: "w", userId: "u" };
const execute = (result: unknown = { number: 7 }) => vi.fn(async () => ({ result }));

describe("recording the PR a worker's agent created", () => {
  it("runs the control plane's own lookup for the workspace's branch and answers its choice", async () => {
    const run = execute({ number: 8 });
    await expect(recordWorkerPullRequest(run, input)).resolves.toEqual({ prNumber: 8 });
    expect(run).toHaveBeenCalledExactlyOnceWith("w", "u", { op: "gh.prSync", params: {} });
  });

  it("answers no number when the lookup found none", async () => {
    await expect(recordWorkerPullRequest(execute(null), input)).resolves.toEqual({ prNumber: null });
  });

  it("names a later repository by its configured name", async () => {
    const run = execute();
    await recordWorkerPullRequest(run, { ...input, repository: "o/other" });
    expect(run).toHaveBeenCalledExactlyOnceWith("w", "u", { op: "gh.prSync", params: {}, repository: "o/other" });
  });
});
