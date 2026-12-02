import { beforeEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ invoke: vi.fn(), route: vi.fn() }));
vi.mock("../runtime", () => ({ nativeInvoke: f.invoke, isElectron: () => true }));
vi.mock("../cloud-github-pr", () => ({ cloudGithubPrRoute: f.route, noteCloudPrDisplayed: vi.fn() }));
import { readCloudPrDirect, resetCloudPrDirect, setCloudPrDirectRepository } from "../cloud-pr-direct";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const id = `cloud://${target.organizationId}/${target.workspaceId}`;
const pr = { number: 7 }, checks = { checks: [], deployments: [], total: 0, passed: 0, failed: 0, pending: 0 };
beforeEach(() => {
  resetCloudPrDirect(); f.invoke.mockReset(); f.route.mockReset();
  f.route.mockReturnValue({ target });
  setCloudPrDirectRepository(() => "withso/project");
});

describe("cloud PR status read on this Mac", () => {
  it("reads details and checks asked for in the same moment once, against the workspace's repository", async () => {
    f.invoke.mockResolvedValue({ pr, checks });
    const [got, checked] = await Promise.all([readCloudPrDirect(id, "pr", 7), readCloudPrDirect(id, "checks", 7)]);
    expect(got).toEqual(pr); expect(checked).toEqual(checks);
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(f.invoke).toHaveBeenCalledWith("cloud_pr_status", { organizationId: target.organizationId, repository: "withso/project", prNumber: 7 });
    // Nothing is kept once a read settles.
    await readCloudPrDirect(id, "pr", 7);
    expect(f.invoke).toHaveBeenCalledTimes(2);
  });

  it("uses a named repository of a workspace of several repositories", async () => {
    f.route.mockReturnValue({ target, repository: { key: `${id}/web`, repository: "withso/web" } });
    f.invoke.mockResolvedValue({ pr, checks });
    await readCloudPrDirect(`${id}/web`, "pr", 7);
    expect(f.invoke.mock.calls[0]![1]).toMatchObject({ repository: "withso/web" });
  });

  it("answers null for a connection this Mac cannot read with, until the account changes", async () => {
    f.invoke.mockRejectedValueOnce(Object.assign(new Error("reads through Zeros"), { code: "GITHUB_UNSUPPORTED" }));
    await expect(readCloudPrDirect(id, "pr", 7)).rejects.toMatchObject({ code: "GITHUB_UNSUPPORTED" });
    expect(readCloudPrDirect(id, "pr", 7)).toBeNull();
    resetCloudPrDirect();
    f.invoke.mockResolvedValue({ pr, checks });
    expect(readCloudPrDirect(id, "pr", 7)).not.toBeNull();
  });

  it("answers null for a Local workspace or an unknown repository", () => {
    f.route.mockReturnValue(null);
    expect(readCloudPrDirect("/Users/me/repo", "pr", 7)).toBeNull();
    f.route.mockReturnValue({ target });
    setCloudPrDirectRepository(() => null);
    expect(readCloudPrDirect(id, "pr", 7)).toBeNull();
  });
});
