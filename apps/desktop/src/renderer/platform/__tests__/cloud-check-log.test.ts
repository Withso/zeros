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
  bridgeGhPrCheckLog: (_bridge: unknown, args: unknown) => f.bridge(args) }));
vi.mock("../bridge/active-bridge", () => ({ getActiveBridge: () => ({}) }));
import { ghPrCheckLog } from "../git";

const cloudId = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const args = { workspaceId: cloudId, prNumber: 7, checkRunId: 41 };
beforeEach(() => {
  f.invoke.mockReset(); f.server.mockReset(); f.bridge.mockReset();
  f.cloud = true; f.electron = true; f.markers = "1";
});

describe("a check's job log", () => {
  it("reads a Local workspace's through the engine with the check run", async () => {
    f.cloud = false;
    f.bridge.mockResolvedValue({ log: "line\n", truncated: false });
    await expect(ghPrCheckLog({ workspaceId: "local-ws", prNumber: 7, checkRunId: 41 })).resolves.toEqual({ log: "line\n", truncated: false });
    expect(f.bridge).toHaveBeenCalledWith({ workspaceId: "local-ws", prNumber: 7, checkRunId: 41 });
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("reads a cloud workspace's on this Mac, pinned to its repository and branch", async () => {
    f.invoke.mockResolvedValue({ log: null, truncated: true });
    await expect(ghPrCheckLog(args)).resolves.toEqual({ log: null, truncated: true });
    expect(f.invoke).toHaveBeenCalledWith("cloud_pr_check_log", {
      organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222",
      expected: { repositoryId: "4242", branch: "feature" }, prNumber: 7, checkRunId: 41, hint: { connection: "s1", checkout: "1" },
    });
    expect(f.server).not.toHaveBeenCalled();
  });

  it("reads through the control plane when main declines or GitHub fails, and outside the Mac app", async () => {
    f.invoke.mockRejectedValue(Object.assign(new Error("x"), { code: "GITHUB_API_ERROR" }));
    f.server.mockResolvedValue({ log: "from the control plane\n", truncated: false });
    await expect(ghPrCheckLog(args)).resolves.toEqual({ log: "from the control plane\n", truncated: false });
    expect(f.server).toHaveBeenCalledWith(cloudId, "gh.prCheckLog", args);
    f.electron = false;
    f.invoke.mockReset();
    await expect(ghPrCheckLog(args)).resolves.toMatchObject({ log: "from the control plane\n" });
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("refuses a reply that isn't a log, and one from an older reader", async () => {
    f.invoke.mockResolvedValue({ log: 7 });
    await expect(ghPrCheckLog(args)).rejects.toThrow();
    f.cloud = false;
    f.bridge.mockRejectedValue(Object.assign(new Error("unknown op"), { code: "VALIDATION_FAILED" }));
    await expect(ghPrCheckLog({ workspaceId: "local-ws", prNumber: 7, checkRunId: 41 })).rejects.toThrow();
  });
});
