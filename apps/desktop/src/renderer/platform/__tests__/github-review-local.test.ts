import { describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ op: vi.fn(async () => ({ id: 1, url: "https://example.test" })) }));
vi.mock("../cloud-github-pr", () => ({ requestCloudGithubPrFor: () => null }));
vi.mock("../cloud-pr-direct", () => ({ readCloudPr: () => null }));
vi.mock("../bridge/active-bridge", () => ({ getActiveBridge: () => ({}) }));
vi.mock("../bridge/workspace-bridge", () => ({ workspaceOp: f.op }));
import { replyPrReviewThread, setPrReviewThreadResolved } from "../github-review";

describe("a Local workspace's thread reply and resolve", () => {
  it("reach the engine's gh without the view's revision", async () => {
    const revision = { headSha: "a".repeat(40), baseSha: "b".repeat(40) };
    await replyPrReviewThread({ workspaceId: "/Users/me/repo", prNumber: 7, commentId: 21, body: "Thanks", revision });
    await setPrReviewThreadResolved({ workspaceId: "/Users/me/repo", prNumber: 7, threadId: "PRRT_1", resolved: true, revision });
    expect(f.op.mock.calls.map(call => (call as unknown[])[2])).toEqual([
      { workspaceId: "/Users/me/repo", prNumber: 7, commentId: 21, body: "Thanks", kind: "reply" },
      { workspaceId: "/Users/me/repo", prNumber: 7, threadId: "PRRT_1", resolved: true, kind: "resolve" },
    ]);
  });
});
