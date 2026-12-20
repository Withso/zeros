import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  bridge: { request: vi.fn() },
  workspaceOp: vi.fn(async () => ({ id: 1, url: "https://github.com/o/r/pull/4#pullrequestreview-1" })),
  cloud: vi.fn((): Promise<unknown> | null => null),
}));

vi.mock("../bridge/active-bridge", () => ({ getActiveBridge: () => mocks.bridge }));
vi.mock("../bridge/workspace-bridge", () => ({ workspaceOp: mocks.workspaceOp }));
vi.mock("../cloud-github-pr", () => ({ requestCloudGithubPrFor: mocks.cloud }));
vi.mock("../cloud-pr-direct", () => ({ readCloudPr: vi.fn(), readCloudPrReviewDiff: vi.fn() }));

import { approvePr } from "../github-review";

const revision = { headSha: "a".repeat(40), baseSha: "b".repeat(40) };

describe("approvePr", () => {
  beforeEach(() => vi.clearAllMocks());

  it("sends the reviewed head and base to the Local engine", async () => {
    await approvePr({ workspaceId: "ws", prNumber: 4, revision });
    expect(mocks.workspaceOp).toHaveBeenCalledWith(
      mocks.bridge,
      "gh.prComment",
      { workspaceId: "ws", prNumber: 4, ...revision, kind: "approve" },
      60_000,
    );
  });

  it("hands a cloud workspace's approval to the cloud route with the shown revision", async () => {
    mocks.cloud.mockReturnValueOnce(Promise.resolve({ id: 2, url: "u" }));
    await approvePr({ workspaceId: "cloud", prNumber: 4, revision });
    expect(mocks.cloud).toHaveBeenCalledWith("cloud", "gh.prComment", { workspaceId: "cloud", prNumber: 4, revision, kind: "approve" });
    expect(mocks.workspaceOp).not.toHaveBeenCalled();
  });
});
