import { beforeEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ invoke: vi.fn(), server: vi.fn(), bridge: vi.fn(), cloud: true, electron: true, markers: "1" }));
vi.mock("../runtime", async (original) => ({ ...(await original<typeof import("../runtime")>()), nativeInvoke: f.invoke,
  isElectron: () => f.electron }));
vi.mock("../cloud-github-pr", () => ({
  requestCloudGithubPrFor: (...args: unknown[]) => f.cloud ? f.server(...args) : null,
  clearCloudGithubPr: () => {}, noteCloudGithubConnectionGeneration: () => {}, requestCloudGithubPr: vi.fn(),
  cloudGithubPrAuthority: () => undefined, cloudGithubPrScope: () => "scope",
  cloudGithubPrRoute: () => f.cloud
    ? ({ target: { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" } })
    : null,
  cloudPrDisplayStamp: () => "s1", cloudPrChangeMarkers: () => ({ connection: "s1", checkout: f.markers }), cloudPrRefVersion: () => 0 }));
vi.mock("../cloud-github-pr-capability", async (original) => ({ ...(await original<typeof import("../cloud-github-pr-capability")>()),
  cloudGithubPrPin: () => ({ repository: "withso/project", repositoryId: "4242", branch: "feature" }) }));
vi.mock("../bridge/workspace-bridge", async (original) => ({ ...(await original<typeof import("../bridge/workspace-bridge")>()),
  bridgeGhPrCheckAnnotations: (_bridge: unknown, args: unknown) => f.bridge(args) }));
vi.mock("../bridge/active-bridge", () => ({ getActiveBridge: () => ({}) }));
import { ghPrCheckAnnotations } from "../git";

const cloudId = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const args = { workspaceId: cloudId, prNumber: 7, checkRunId: 41 };
beforeEach(() => {
  f.invoke.mockReset(); f.server.mockReset(); f.bridge.mockReset();
  f.cloud = true; f.electron = true; f.markers = "1";
});

describe("a failed check's annotations", () => {
  it("reads a Local workspace's through the engine with the check run", async () => {
    f.cloud = false;
    f.bridge.mockResolvedValue({ reason: "Process completed with exit code 1." });
    await expect(ghPrCheckAnnotations({ workspaceId: "local-ws", prNumber: 7, checkRunId: 41 }))
      .resolves.toEqual({ reason: "Process completed with exit code 1." });
    expect(f.bridge).toHaveBeenCalledWith({ workspaceId: "local-ws", prNumber: 7, checkRunId: 41 });
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("fails when an older engine has no such read", async () => {
    f.cloud = false;
    f.bridge.mockRejectedValue(Object.assign(new Error("unknown op"), { code: "VALIDATION_FAILED" }));
    await expect(ghPrCheckAnnotations({ workspaceId: "local-ws", prNumber: 7, checkRunId: 41 })).rejects.toThrow();
  });

  it("reads a cloud workspace's on this Mac, pinned to its repository and branch", async () => {
    f.invoke.mockResolvedValue({ reason: null });
    await expect(ghPrCheckAnnotations(args)).resolves.toEqual({ reason: null });
    expect(f.invoke).toHaveBeenCalledWith("cloud_pr_check_annotations", {
      organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222",
      expected: { repositoryId: "4242", branch: "feature" }, prNumber: 7, checkRunId: 41, hint: { connection: "s1", checkout: "1" },
    });
    expect(f.server).not.toHaveBeenCalled();
  });

  it.each([
    ["declines", () => f.invoke.mockResolvedValue({ declined: true })],
    ["cannot read it", () => f.invoke.mockRejectedValue(Object.assign(new Error("x"), { code: "MAC_READ_UNAVAILABLE" }))],
    ["could not reach GitHub", () => f.invoke.mockRejectedValue(Object.assign(new Error("x"), { code: "GITHUB_API_ERROR" }))],
  ])("reads through the control plane when main %s", async (_why, arrange) => {
    arrange();
    f.server.mockResolvedValue({ reason: "Billing failed." });
    await expect(ghPrCheckAnnotations(args)).resolves.toEqual({ reason: "Billing failed." });
    expect(f.server).toHaveBeenCalledWith(cloudId, "gh.prCheckAnnotations", args);
  });

  it("reads through the control plane outside the Mac app", async () => {
    f.electron = false;
    f.server.mockResolvedValue({ reason: "Billing failed." });
    await expect(ghPrCheckAnnotations(args)).resolves.toEqual({ reason: "Billing failed." });
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("fails, without retrying, when a control plane without the read refuses it or GitHub's limit is reached", async () => {
    f.invoke.mockResolvedValue({ declined: true });
    f.server.mockRejectedValue(Object.assign(new Error("invalid_request"), { code: "invalid_request" }));
    await expect(ghPrCheckAnnotations(args)).rejects.toThrow();
    f.invoke.mockReset().mockRejectedValue(Object.assign(new Error("limit"), { code: "GITHUB_RATE_LIMITED" }));
    f.server.mockReset();
    await expect(ghPrCheckAnnotations(args)).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED" });
    expect(f.server).not.toHaveBeenCalled();
  });

  it("drops a reply that arrives after the checkout changed", async () => {
    f.invoke.mockImplementation(async () => { f.markers = "2"; return { reason: "Old" }; });
    await expect(ghPrCheckAnnotations(args)).rejects.toThrow(/changed/);
  });

  it("refuses a reply that isn't a reason", async () => {
    f.invoke.mockResolvedValue({ reason: 7 });
    await expect(ghPrCheckAnnotations(args)).rejects.toThrow();
  });
});
