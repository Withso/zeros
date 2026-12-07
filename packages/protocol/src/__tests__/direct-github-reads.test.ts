import { describe, expect, it } from "vitest";
import {
  DIRECT_GITHUB_CAPABILITY, DIRECT_GITHUB_FEATURE, DIRECT_GITHUB_PR_OPERATION, DIRECT_GITHUB_PR_PARTS, READ_OPERATIONS,
  DirectGithubPrReadParamsSchema, DirectGithubPrReadResultSchema, directGithubPrUnanswered, isDirectGithubFrame,
  isDirectReadFrame, type DirectGithubPrReadParams,
} from "../cloud-v2-reads";

const params: DirectGithubPrReadParams = { prNumber: 12, parts: ["status", "commits"], expected: { repositoryId: "42", branch: "feature/a" } };
const request = (p: unknown = params) => ({ type: "WORKSPACE_REQUEST", id: "r1", op: DIRECT_GITHUB_PR_OPERATION, params: p });
const target = { repository: "acme/app", repositoryId: "42", branch: "feature/a", baseBranch: "main", headSha: "a".repeat(40) };

describe("direct-github-v1 request", () => {
  it("names one feature and capability, and the Mac reader's parts", () => {
    expect(DIRECT_GITHUB_FEATURE).toBe("direct-github-v1");
    expect(DIRECT_GITHUB_CAPABILITY).toBe(DIRECT_GITHUB_FEATURE);
    expect(DIRECT_GITHUB_PR_PARTS).toEqual(["status", "commits", "timeline", "inline"]);
  });

  it("is answered only on a socket that listed the capability: a read socket without it refuses the operation", () => {
    // An older worker admits only READ_OPERATIONS, so the request is refused and the client reads through the route.
    expect(READ_OPERATIONS).not.toContain(DIRECT_GITHUB_PR_OPERATION);
    expect(isDirectReadFrame(request())).toBe(false);
    expect(isDirectGithubFrame(request())).toBe(true);
  });

  it("accepts a folder, every part once, and a pinned repository", () => {
    expect(DirectGithubPrReadParamsSchema.parse({ ...params, folder: "api", parts: [...DIRECT_GITHUB_PR_PARTS] })).toBeTruthy();
  });

  it.each([
    ["no parts", { ...params, parts: [] }],
    ["a repeated part", { ...params, parts: ["status", "status"] }],
    ["an unknown part", { ...params, parts: ["diff"] }],
    ["no pin", { prNumber: 12, parts: ["status"] }],
    ["a pin with a repository name to select", { ...params, expected: { ...params.expected, repository: "acme/other" } }],
    ["a branch Git refuses", { ...params, expected: { repositoryId: "42", branch: "a..b" } }],
    ["a folder that leaves the workspace", { ...params, folder: ".." }],
    ["a nested folder", { ...params, folder: "a/b" }],
    ["a zero PR", { ...params, prNumber: 0 }],
    ["an extra field", { ...params, token: "x" }],
  ])("refuses %s", (_name, value) => {
    expect(isDirectGithubFrame(request(value))).toBe(false);
  });

  it("refuses anything that is not a WORKSPACE_REQUEST with an id", () => {
    for (const frame of [null, [], "github.prRead", { ...request(), type: "WORKSPACE_RESPONSE" }, { ...request(), id: "" },
      { ...request(), op: "gh.prGet" }]) expect(isDirectGithubFrame(frame), JSON.stringify(frame)).toBe(false);
  });
});

describe("direct-github-v1 reply", () => {
  const status = { pr: { number: 12 }, checks: { checks: [] } };

  it("answers every asked part that is present and not declined", () => {
    expect(directGithubPrUnanswered(params, { target, ...status, commits: [], declined: [] })).toEqual([]);
  });

  it("leaves declined parts, and a status missing either half, to the control plane", () => {
    expect(directGithubPrUnanswered(params, { target, ...status, commits: [], declined: ["commits"] })).toEqual(["commits"]);
    expect(directGithubPrUnanswered(params, { target, pr: status.pr, commits: [], declined: [] })).toEqual(["status"]);
  });

  it("leaves every part to the control plane for another repository or branch", () => {
    expect(directGithubPrUnanswered(params, { target: { ...target, repositoryId: "43" }, ...status, commits: [], declined: [] }))
      .toEqual(["status", "commits"]);
    expect(directGithubPrUnanswered(params, { target: { ...target, branch: "main" }, ...status, commits: [], declined: [] }))
      .toEqual(["status", "commits"]);
  });

  it("leaves every part to the control plane for a reply it cannot read, including one with a later field", () => {
    for (const reply of [null, {}, { target, declined: ["diff"] }, { target, declined: [], later: true }, { target: { ...target, headSha: "x" }, declined: [] }])
      expect(directGithubPrUnanswered(params, reply), JSON.stringify(reply)).toEqual(["status", "commits"]);
  });

  it("accepts a checkout with no head yet", () => {
    expect(DirectGithubPrReadResultSchema.safeParse({ target: { ...target, headSha: null }, declined: [] }).success).toBe(true);
  });
});
