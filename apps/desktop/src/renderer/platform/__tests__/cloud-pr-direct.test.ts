import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({
  invoke: vi.fn(), route: vi.fn(), pin: vi.fn(), note: vi.fn(), stamp: "s1", load: vi.fn(),
  status: undefined as unknown, loading: false, version: 0, updatedAt: 0,
}));
vi.mock("../runtime", () => ({ nativeInvoke: f.invoke, isElectron: () => true }));
vi.mock("../cloud-github-pr", () => ({ cloudGithubPrRoute: f.route, noteCloudPrDisplayed: f.note, cloudPrDisplayStamp: () => f.stamp }));
vi.mock("../cloud-github-pr-capability", () => ({ cloudGithubPrPin: f.pin }));
vi.mock("../../features/team/team-store", () => ({ getTeamStoreState: () => ({ me: { user: { id: "user-1" } } }) }));
vi.mock("../cloud-github-connection", () => ({
  cloudGithubConnectionKey: (user: string, org: string) => JSON.stringify([user, org, "cloud"]),
  cloudGithubConnectionCache: {
    peekSnapshot: () => ({ data: f.status, loading: f.loading, error: null, invalidationVersion: f.version, updatedAt: f.updatedAt }),
    load: f.load,
  },
  readCloudGithubConnection: vi.fn(),
}));
import { readCloudPrDirect, resetCloudPrDirect } from "../cloud-pr-direct";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const id = `cloud://${target.organizationId}/${target.workspaceId}`;
const head = "a".repeat(40), base = "b".repeat(40);
const pr = { number: 7, headSha: head, baseSha: base }, checks = { checks: [], deployments: [], total: 0, passed: 0, failed: 0, pending: 0 };
const app = (githubUserId: string | null, method = "github-app", health = "connected") => ({
  generation: "g", selectedMethod: method, methods: { "github-app": { configured: true, health, login: "contributor", ...(githubUserId ? { githubUserId } : {}) },
    pat: { configured: false, health: "not-connected" } } });
const pinned = { repository: "withso/project", repositoryId: "4242", branch: "feature" };

let prNumber = 100;
beforeEach(async () => {
  f.invoke.mockReset(); f.route.mockReset(); f.pin.mockReset(); f.note.mockReset(); f.load.mockReset();
  f.load.mockResolvedValue(undefined);
  f.route.mockReturnValue({ target });
  f.pin.mockReturnValue(pinned);
  f.status = app("77"); f.loading = false; f.stamp = "s1"; f.version = 0; f.updatedAt = Date.now();
  resetCloudPrDirect();
  // The connection module loads lazily on first use; the next read starts the status read that confirms it.
  void readCloudPrDirect(id, "pr", 1)?.catch(() => {});
  await vi.dynamicImportSettled();
  void readCloudPrDirect(id, "pr", 1)?.catch(() => {});
  await Promise.resolve(); await Promise.resolve();
  f.load.mockClear();
  f.invoke.mockReset();
  prNumber++;
});

describe("cloud PR status read on this Mac", () => {
  it("reads details and checks once, with the catalog's pin and the cloud connection's App login", async () => {
    f.invoke.mockResolvedValue({ pr: { ...pr, number: prNumber }, checks });
    const [got, checked] = await Promise.all([readCloudPrDirect(id, "pr", prNumber), readCloudPrDirect(id, "checks", prNumber)]);
    expect(got).toMatchObject({ number: prNumber }); expect(checked).toEqual(checks);
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(f.invoke).toHaveBeenCalledWith("cloud_pr_status", { ...pinned, prNumber, githubUserId: "77" });
    expect(f.pin).toHaveBeenCalledWith(id);
  });

  it("keeps a read shared with views asking while it is outstanding", async () => {
    let release!: (value: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const one = readCloudPrDirect(id, "pr", prNumber);
    await Promise.resolve(); await Promise.resolve();
    const two = readCloudPrDirect(id, "checks", prNumber);
    release({ pr, checks });
    await Promise.all([one, two]);
    expect(f.invoke).toHaveBeenCalledOnce();
  });

  it("uses a named repository's own pin in a workspace of several repositories", async () => {
    f.route.mockReturnValue({ target, repository: { key: `${id}/web`, repository: "withso/web" } });
    f.invoke.mockResolvedValue({ pr, checks });
    await readCloudPrDirect(`${id}/web`, "pr", prNumber);
    expect(f.pin).toHaveBeenCalledWith(`${id}/web`);
  });

  it("answers null without a catalog pin, or unless the cloud connection uses a connected GitHub App", () => {
    f.pin.mockReturnValue(null);
    expect(readCloudPrDirect(id, "pr", prNumber)).toBeNull();
    f.pin.mockReturnValue(pinned);
    for (const status of [app("77", "pat"), app(null), app("77", "github-app", "expired"), undefined]) {
      f.status = status;
      expect(readCloudPrDirect(id, "pr", prNumber)).toBeNull();
    }
    expect(f.invoke).not.toHaveBeenCalled();
  });

  describe("the cloud connection status the Mac path depends on", () => {
    beforeEach(() => { resetCloudPrDirect(); vi.useFakeTimers({ toFake: ["Date"] }); });
    afterEach(() => { vi.useRealTimers(); });
    const settleLoad = async () => { await Promise.resolve(); await Promise.resolve(); };

    it("starts one shared status read on a cold Mac (absent key reports loading), then reads PRs on this Mac", async () => {
      f.status = undefined; f.loading = true; f.version = 5;
      let finish!: () => void;
      f.load.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      expect(readCloudPrDirect(id, "pr", prNumber)).toBeNull();
      expect(f.load).toHaveBeenCalledOnce();
      expect(readCloudPrDirect(id, "pr", prNumber)).toBeNull();
      expect(f.load).toHaveBeenCalledOnce();
      f.status = app("77"); f.loading = false; f.updatedAt = Date.now();
      finish(); await settleLoad();
      f.invoke.mockResolvedValue({ pr, checks });
      await expect(readCloudPrDirect(id, "pr", prNumber)).resolves.toEqual(pr);
    });

    it("retries a failed status read after a pause", async () => {
      f.status = undefined; f.version = 6;
      f.load.mockRejectedValueOnce(new Error("offline"));
      expect(readCloudPrDirect(id, "pr", prNumber)).toBeNull();
      await settleLoad();
      expect(readCloudPrDirect(id, "pr", prNumber)).toBeNull();
      expect(f.load).toHaveBeenCalledOnce();
      vi.setSystemTime(Date.now() + 31_000);
      readCloudPrDirect(id, "pr", prNumber);
      expect(f.load).toHaveBeenCalledTimes(2);
    });

    it("retires a selection after the connection changes here, until the replacement is confirmed", async () => {
      f.version = 7; f.status = app("77");
      readCloudPrDirect(id, "pr", prNumber);
      await settleLoad();
      f.invoke.mockResolvedValue({ pr, checks });
      expect(readCloudPrDirect(id, "pr", prNumber)).not.toBeNull();
      // Another method was selected here: the cache keeps the old status but invalidates it.
      f.version = 8;
      vi.setSystemTime(Date.now() + 31_000);
      expect(readCloudPrDirect(id, "pr", prNumber)).toBeNull();
      f.status = app("77", "pat");
      await settleLoad();
      expect(readCloudPrDirect(id, "pr", prNumber)).toBeNull();
    });

    it("revalidates a confirmed status every five minutes, still reading on this Mac meanwhile", async () => {
      f.version = 9; f.status = app("77");
      readCloudPrDirect(id, "pr", prNumber);
      await settleLoad();
      f.load.mockClear();
      f.updatedAt = Date.now() - 5 * 60_000 - 1;
      vi.setSystemTime(Date.now() + 31_000);
      f.invoke.mockResolvedValue({ pr, checks });
      expect(readCloudPrDirect(id, "pr", prNumber)).not.toBeNull();
      expect(f.load).toHaveBeenCalledOnce();
    });
  });

  it("answers null for a Local workspace", () => {
    f.route.mockReturnValue(null);
    expect(readCloudPrDirect("/Users/me/repo", "pr", prNumber)).toBeNull();
  });

  it("after main declines a PR, reads it through the control plane for a while, for that PR only", async () => {
    f.invoke.mockRejectedValueOnce(Object.assign(new Error("read through Zeros"), { code: "MAC_READ_UNAVAILABLE" }));
    await expect(readCloudPrDirect(id, "pr", prNumber)).rejects.toMatchObject({ code: "MAC_READ_UNAVAILABLE" });
    expect(readCloudPrDirect(id, "pr", prNumber)).toBeNull();
    f.invoke.mockResolvedValue({ pr, checks });
    await expect(readCloudPrDirect(id, "pr", prNumber + 1000)).resolves.toEqual(pr);
    // Another account or connection generation asks main again.
    f.stamp = "s2";
    await expect(readCloudPrDirect(id, "pr", prNumber)).resolves.toEqual(pr);
  });

  it("does not hand a refusal made under an earlier account or pin to the control plane", async () => {
    let fail!: (error: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const late = readCloudPrDirect(id, "pr", prNumber);
    f.stamp = "s2";
    fail(Object.assign(new Error("read through Zeros"), { code: "MAC_READ_UNAVAILABLE" }));
    await expect(late).rejects.toThrow(/changed/);
  });

  it("records the shown revision only from a details read, under the generation the read started in", async () => {
    f.invoke.mockResolvedValue({ pr, checks });
    await readCloudPrDirect(id, "checks", prNumber);
    expect(f.note).not.toHaveBeenCalled();
    await readCloudPrDirect(id, "pr", prNumber);
    expect(f.note).toHaveBeenCalledWith(id, prNumber, head, base, "s1");
    f.note.mockReset();
    let release!: (value: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const late = readCloudPrDirect(id, "pr", prNumber);
    f.stamp = "s2";
    release({ pr, checks });
    await expect(late).rejects.toThrow(/changed/);
    expect(f.note).not.toHaveBeenCalled();
  });
});
