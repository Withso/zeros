import { beforeEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ invoke: vi.fn(), route: vi.fn(), pin: vi.fn(), stamp: "s1" as string | null,
  /** Replaces the stamp from the Nth lookup on, to change the lifetime between two steps of one read. */
  changeAt: Infinity, lookups: 0, generation: "a".repeat(64), writeListeners: [] as Array<() => void>,
  base: undefined as string | undefined, presentation: "0" }));
vi.mock("../runtime", () => ({ nativeInvoke: f.invoke, isElectron: () => true }));
vi.mock("../cloud-github-pr", () => ({ cloudGithubPrRoute: f.route,
  cloudPrDisplayStamp: () => ++f.lookups >= f.changeAt ? "changed" : f.stamp,
  cloudPrBaseStamp: () => f.base ?? f.stamp,
  cloudPrChangeMarkers: () => ({ connection: f.base ?? f.stamp ?? "none", checkout: "1", presentation: f.presentation, generation: f.generation }),
  onCloudGithubPrWrite: (listener: () => void) => { f.writeListeners.push(listener); return () => {}; } }));
vi.mock("../cloud-github-pr-capability", () => ({ cloudGithubPrPin: f.pin }));
import { cloudPrLiveCadenceMs, readCloudPr, readCloudPrDirect, resetCloudPrDirect } from "../cloud-pr-direct";
import { cloudScopedId, cloudTargetForValue, parseCloudScopedId } from "../bridge/cloud-workspace-key";
import { CloudPrStatusRequestSchema } from "../../../../electron/cloud-pr-reader";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const id = `cloud://${target.organizationId}/${target.workspaceId}`;
const pr = { number: 7 }, checks = { checks: [], deployments: [], total: 0, passed: 0, failed: 0, pending: 0 };
const pinned = { repository: "withso/project", repositoryId: "4242", branch: "feature" };
const declined = () => Object.assign(new Error("read through Zeros"), { code: "MAC_READ_UNAVAILABLE" });
beforeEach(() => {
  resetCloudPrDirect();
  f.invoke.mockReset(); f.route.mockReset(); f.pin.mockReset();
  f.route.mockReturnValue({ target });
  f.pin.mockReturnValue(pinned);
  f.stamp = "s1"; f.changeAt = Infinity; f.lookups = 0; f.generation = "a".repeat(64); f.base = undefined; f.presentation = "0";
});

describe("cloud PR status read on this Mac", () => {
  it("names only the workspace and PR (with the catalog's pin as a hint), and reads details and checks once", async () => {
    f.invoke.mockResolvedValue({ pr, checks });
    const [got, checked] = await Promise.all([readCloudPrDirect(id, "pr", 7), readCloudPrDirect(id, "checks", 7)]);
    expect(got).toEqual(pr); expect(checked).toEqual(checks);
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(f.invoke).toHaveBeenCalledWith("cloud_pr_status", { ...target, prNumber: 7,
      expected: { repositoryId: "4242", branch: "feature" }, hint: { connection: "s1", checkout: "1", presentation: "0", generation: "a".repeat(64) },
      pace: 5_000 });
  });

  it("names the repository folder of a workspace of several", async () => {
    f.route.mockReturnValue({ target, repository: { key: `${id}/web`, repository: "withso/web" } });
    f.invoke.mockResolvedValue({ pr, checks });
    await readCloudPrDirect(`${id}/web`, "pr", 7);
    expect(f.pin).toHaveBeenCalledWith(`${id}/web`);
    expect(f.invoke.mock.calls[0]![1]).toMatchObject({ folder: "web" });
  });

  it("keeps a read shared with views asking while it is outstanding", async () => {
    let release!: (value: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const one = readCloudPrDirect(id, "pr", 7);
    await Promise.resolve(); await Promise.resolve();
    const two = readCloudPrDirect(id, "checks", 7);
    release({ pr, checks });
    await Promise.all([one, two]);
    expect(f.invoke).toHaveBeenCalledOnce();
  });

  it("answers null without a catalog pin, or for a Local workspace", () => {
    f.pin.mockReturnValue(null);
    expect(readCloudPrDirect(id, "pr", 7)).toBeNull();
    f.route.mockReturnValue(null);
    expect(readCloudPrDirect("/Users/me/repo", "pr", 7)).toBeNull();
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("after main declines a PR, reads it through the control plane for a while, for that PR and lifetime only", async () => {
    f.invoke.mockRejectedValueOnce(declined());
    await expect(readCloudPrDirect(id, "pr", 7)).rejects.toMatchObject({ code: "MAC_READ_UNAVAILABLE" });
    expect(readCloudPrDirect(id, "pr", 7)).toBeNull();
    f.invoke.mockResolvedValue({ pr, checks });
    await expect(readCloudPrDirect(id, "pr", 8)).resolves.toEqual(pr);
    f.stamp = "s2";
    await expect(readCloudPrDirect(id, "pr", 7)).resolves.toEqual(pr);
  });

  it("does not deliver a reply, or a refusal, made under an earlier account or pin", async () => {
    let release!: (value: unknown) => void, fail!: (error: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const late = readCloudPrDirect(id, "pr", 7);
    f.stamp = "s2";
    release({ pr, checks });
    await expect(late).rejects.toThrow(/changed/);
    f.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const refused = readCloudPrDirect(id, "pr", 7);
    f.stamp = "s3";
    fail(declined());
    await expect(refused).rejects.toThrow(/changed/);
  });
});

describe("the request main receives", () => {
  it("passes main's schema for targets as the real workspace parsers produce them (root, named checkout, engine id)", async () => {
    f.invoke.mockResolvedValue({ pr, checks });
    const scoped = parseCloudScopedId(cloudScopedId(target, "engine-workspace"))!;
    expect(scoped).toHaveProperty("id");
    expect(cloudTargetForValue(id)).toHaveProperty("relativePath", "");
    for (const parsed of [cloudTargetForValue(id)!, cloudTargetForValue(`${id}/web`)!, scoped]) {
      f.route.mockReturnValue({ target: parsed });
      f.invoke.mockClear();
      resetCloudPrDirect();
      await readCloudPrDirect(id, "pr", 7);
      expect(CloudPrStatusRequestSchema.safeParse(f.invoke.mock.calls[0]![1]).success).toBe(true);
    }
  });
});

describe("a native reply without both parts", () => {
  it("is main declining: the control plane reads the PR", async () => {
    f.invoke.mockResolvedValueOnce(null);
    const server = vi.fn(async () => pr);
    await expect(readCloudPr(id, "pr", 7, server)).resolves.toEqual(pr);
    expect(server).toHaveBeenCalledOnce();
  });
});

describe("a refusal made under an earlier confirmed generation", () => {
  it("starts no server read and is not remembered for the current one", async () => {
    let fail!: (error: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const server = vi.fn(async () => pr);
    const late = readCloudPr(id, "pr", 7, server);
    // Settings confirms the same healthy App again (a new generation); the old read's refusal arrives afterwards.
    f.generation = "b".repeat(64);
    f.invoke.mockResolvedValue({ pr, checks });
    fail(declined());
    // A connection change is the caller's: no automatic retry under it, no server read, nothing remembered.
    await expect(late).rejects.toThrow(/changed/);
    expect(server).not.toHaveBeenCalled();
    await expect(readCloudPrDirect(id, "pr", 7)).resolves.toEqual(pr);
  });
});

describe("readCloudPr: the control plane when this Mac cannot read", () => {
  it("falls back for a declined PR, and only under the lifetime the read started in", async () => {
    const server = vi.fn(async () => ({ number: 7, from: "server" }));
    f.invoke.mockRejectedValueOnce(declined());
    await expect(readCloudPr(id, "pr", 7, server)).resolves.toEqual({ number: 7, from: "server" });
    // The lifetime changes after main's refusal is accepted and before the fallback would start: lookups are the
    // fallback's capture, the read's capture, its refusal check, then the fallback's own check.
    resetCloudPrDirect();
    server.mockClear();
    f.lookups = 0; f.changeAt = 4;
    f.invoke.mockRejectedValueOnce(declined()).mockResolvedValueOnce({ pr, checks });
    // The stale refusal starts no server read; the read runs once more under the new lifetime instead.
    await expect(readCloudPr(id, "checks", 7, server)).resolves.toEqual(checks);
    expect(server).not.toHaveBeenCalled();
  });

  it("uses the control plane directly when this Mac does not read the PR, and passes other errors through", async () => {
    const server = vi.fn(async () => pr);
    f.pin.mockReturnValue(null);
    await expect(readCloudPr(id, "pr", 7, server)).resolves.toEqual(pr);
    f.pin.mockReturnValue(pinned);
    f.invoke.mockRejectedValueOnce(Object.assign(new Error("limited"), { code: "GITHUB_RATE_LIMITED" }));
    server.mockClear();
    await expect(readCloudPr(id, "pr", 7, server)).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED" });
    expect(server).not.toHaveBeenCalled();
  });
});

describe("Conductor's cadence for a PR this Mac reads itself", () => {
  it("is 5 s, 1 s while mergeability is unknown, and none for a PR read through the control plane", async () => {
    expect(cloudPrLiveCadenceMs(id, 7)).toBe(5_000);
    expect(cloudPrLiveCadenceMs(id, 7, { state: "ready", mergeableState: "unknown" })).toBe(1_000);
    expect(cloudPrLiveCadenceMs(id, null)).toBeNull();
    f.invoke.mockRejectedValueOnce(declined());
    await readCloudPrDirect(id, "pr", 7)!.catch(() => {});
    expect(cloudPrLiveCadenceMs(id, 7)).toBeNull();
    f.pin.mockReturnValue(null);
    expect(cloudPrLiveCadenceMs(id, 8)).toBeNull();
  });
});

describe("Conductor's cadence and budget (cadence review)", () => {
  it("does not poll a merged or closed PR, and uses 1 s only for an open PR whose mergeability is unknown", () => {
    expect(cloudPrLiveCadenceMs(id, 7, { state: "merged", mergeableState: "unknown" })).toBeNull();
    expect(cloudPrLiveCadenceMs(id, 7, { state: "closed" })).toBeNull();
    expect(cloudPrLiveCadenceMs(id, 7, { state: "draft", mergeableState: "unknown" })).toBe(1_000);
  });

  it("slows to once a minute while GitHub reports fewer than 1,000 points left", async () => {
    f.invoke.mockResolvedValue({ pr, checks, rateLimit: { remaining: 900, resetAt: Date.now() + 600_000 } });
    await readCloudPrDirect(id, "pr", 7);
    expect(cloudPrLiveCadenceMs(id, 7, { state: "ready" })).toBe(60_000);
  });

  it("never answers from a settled read: each read reaches main (which applies current access), as Conductor's fresh command", async () => {
    f.invoke.mockResolvedValue({ pr, checks });
    await readCloudPrDirect(id, "pr", 7);
    await readCloudPrDirect(id, "checks", 7);
    expect(f.invoke).toHaveBeenCalledTimes(2);
  });

  it("does not join a read in flight from before a write", async () => {
    let release!: (value: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const before = readCloudPrDirect(id, "pr", 7);
    await Promise.resolve();
    for (const listener of f.writeListeners) listener();
    f.invoke.mockResolvedValue({ pr: { ...pr, title: "saved" }, checks });
    await expect(readCloudPrDirect(id, "pr", 7)).resolves.toMatchObject({ title: "saved" });
    release({ pr, checks });
    await before;
  });

  it("windows the island's later reads until just before the next cadence boundary", async () => {
    const { cloudPrReadWindowMs } = await import("../cloud-pr-direct");
    expect(cloudPrReadWindowMs(5_000, 10_300)).toBe(4_600);
    // Within a second of a tick, the window also covers that tick.
    expect(cloudPrReadWindowMs(5_000, 14_950)).toBe(4_950);
    expect(cloudPrReadWindowMs(5_000, 15_000)).toBe(4_900);
  });
});

describe("refusal and write generations (cadence review 4)", () => {
  it("retries a read superseded by a refusal or write once, within the same account and connection", async () => {
    let fail!: (error: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const server = vi.fn(async () => pr);
    const late = readCloudPr(id, "pr", 7, server);
    f.presentation = "1"; f.stamp = "s1-after-refusal"; f.base = "s1";
    f.invoke.mockResolvedValue({ pr, checks });
    fail(declined());
    await expect(late).resolves.toEqual(pr);
    expect(server).not.toHaveBeenCalled();
  });

  it("keeps a declined PR declined across refusals, so a persistent denial does not re-ask main each time", async () => {
    f.invoke.mockRejectedValueOnce(declined());
    await readCloudPrDirect(id, "pr", 7)!.catch(() => {});
    f.presentation = "1"; f.stamp = "s1-after-refusal"; f.base = "s1";
    expect(readCloudPrDirect(id, "pr", 7)).toBeNull();
  });
});
