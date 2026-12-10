import { beforeEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ invoke: vi.fn(), server: vi.fn() }));
vi.mock("../runtime", async (original) => ({ ...(await original<typeof import("../runtime")>()), nativeInvoke: f.invoke, isElectron: () => true }));
vi.mock("../cloud-github-pr", () => ({ requestCloudGithubPrFor: f.server, clearCloudGithubPr: () => {},
  noteCloudGithubConnectionGeneration: () => {}, requestCloudGithubPr: vi.fn(), cloudGithubPrAuthority: () => undefined,
  cloudGithubPrScope: () => "scope",
  cloudGithubPrRoute: () => ({ target: { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" } }),
  cloudPrDisplayStamp: () => "s1", cloudPrChangeMarkers: () => ({ connection: "s1", checkout: "1" }), cloudPrRefVersion: () => 0 }));
vi.mock("../cloud-github-pr-capability", async (original) => ({ ...(await original<typeof import("../cloud-github-pr-capability")>()), cloudGithubPrPin: () => ({ repository: "withso/project", repositoryId: "4242", branch: "feature" }) }));
import { ghPrCommits, ghPrReviews } from "../git";
import { getPrInlineReview } from "../github-review";
import { resetCloudPrDirect } from "../cloud-pr-direct";

const workspaceId = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const commits = [{ sha: "1".repeat(40) }], timeline = [{ kind: "review", id: 1 }];
const inline = { headSha: "a".repeat(40), baseSha: "b".repeat(40), threads: [], annotations: [] };
beforeEach(() => { resetCloudPrDirect(); f.invoke.mockReset(); f.server.mockReset(); f.server.mockResolvedValue(null); });

describe("Review on a PR this Mac can read", () => {
  it("reads commits, reviews and the inline review without a control-plane GitHub read", async () => {
    f.invoke.mockImplementation(async (_command: string, args: { parts?: string[] }) =>
      ({ declined: [], ...(args.parts?.includes("commits") ? { commits, timeline } : { inline }) }));
    await expect(Promise.all([ghPrCommits({ workspaceId, prNumber: 7 }), ghPrReviews({ workspaceId, prNumber: 7 })]))
      .resolves.toEqual([commits, timeline]);
    await expect(getPrInlineReview({ workspaceId, prNumber: 7 })).resolves.toEqual(inline);
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(f.server).not.toHaveBeenCalled();
  });

  it("reads each operation main declines through the control plane, and only that one", async () => {
    f.invoke.mockResolvedValue({ commits, declined: ["timeline", "inline"] });
    f.server.mockImplementation(async (_id: string, op: string) => op === "gh.prReviews" ? [{ from: "server" }] : { from: "server", op });
    await expect(Promise.all([ghPrCommits({ workspaceId, prNumber: 7 }), ghPrReviews({ workspaceId, prNumber: 7 })]))
      .resolves.toEqual([commits, [{ from: "server" }]]);
    await expect(getPrInlineReview({ workspaceId, prNumber: 7 })).resolves.toEqual({ from: "server", op: "gh.prInlineReview" });
    expect(f.server.mock.calls.map(([, op]) => op)).toEqual(["gh.prReviews", "gh.prInlineReview"]);
  });

  it("reads through the control plane when main has no App credential, another account, or a token connection", async () => {
    f.invoke.mockRejectedValue(Object.assign(new Error("This pull request is read through Zeros."), { code: "MAC_READ_UNAVAILABLE" }));
    f.server.mockResolvedValue(["server"]);
    await ghPrCommits({ workspaceId, prNumber: 7 });
    await ghPrReviews({ workspaceId, prNumber: 7 });
    await getPrInlineReview({ workspaceId, prNumber: 7 });
    expect(f.server.mock.calls.map(([, op]) => op)).toEqual(["gh.prCommits", "gh.prReviews", "gh.prInlineReview"]);
  });
});
