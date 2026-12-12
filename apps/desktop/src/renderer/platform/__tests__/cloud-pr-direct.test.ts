import { beforeEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ invoke: vi.fn(), route: vi.fn(), pin: vi.fn(), stamp: "s1" as string | null, checkout: "1",
  head: null as string | null, writes: 0, refs: 0,
  /** Replaces the stamp from the Nth lookup on, to change the lifetime between two steps of one read. */
  changeAt: Infinity, lookups: 0, generation: "a".repeat(64) }));
vi.mock("../runtime", () => ({ nativeInvoke: f.invoke, isElectron: () => true }));
vi.mock("../cloud-github-pr", () => ({ cloudGithubPrRoute: f.route,
  cloudPrDisplayStamp: () => ++f.lookups >= f.changeAt ? "changed" : f.stamp,
  cloudPrChangeMarkers: () => ({ connection: f.stamp ?? "none", checkout: f.checkout, generation: f.generation }),
  cloudPrRefVersion: () => f.refs }));
vi.mock("../cloud-github-pr-writes", () => ({ cloudGithubPrWriteVersion: () => f.writes }));
vi.mock("../cloud-github-pr-capability", () => ({ cloudGithubPrPin: f.pin, cloudGithubPrHead: () => f.head }));
import { discoverCloudPr, readCloudPr, readCloudPrDirect, readCloudPrReviewDiff, resetCloudPrDirect, retryCloudPrReviewDiff }
  from "../cloud-pr-direct";
import { cloudRequestCensus } from "../cloud-request-census";
import { cloudScopedId, cloudTargetForValue, parseCloudScopedId } from "../bridge/cloud-workspace-key";
import { CloudPrDiscoverRequestSchema, CloudPrStatusRequestSchema } from "../../../../electron/cloud-pr-reader";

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
  f.stamp = "s1"; f.changeAt = Infinity; f.lookups = 0; f.generation = "a".repeat(64); f.checkout = "1"; f.head = null; f.writes = 0; f.refs = 0;
  vi.useRealTimers();
});

describe("cloud PR status read on this Mac", () => {
  it("names only the workspace and PR (with the catalog's pin as a hint), and reads details and checks once", async () => {
    f.invoke.mockResolvedValue({ pr, checks });
    const [got, checked] = await Promise.all([readCloudPrDirect(id, "pr", 7), readCloudPrDirect(id, "checks", 7)]);
    expect(got).toEqual(pr); expect(checked).toEqual(checks);
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(f.invoke).toHaveBeenCalledWith("cloud_pr_status", { ...target, prNumber: 7,
      expected: { repositoryId: "4242", branch: "feature" }, hint: { connection: "s1", checkout: "1", generation: "a".repeat(64) } });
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

  it("falls back when main answers a decline as a reply rather than an IPC error", async () => {
    f.invoke.mockResolvedValueOnce({ declined: ["status", "commits", "timeline", "inline"] });
    await expect(readCloudPr(id, "pr", 7, () => Promise.resolve("server"))).resolves.toBe("server");
    expect(readCloudPrDirect(id, "pr", 7)).toBeNull();
  });

  it("does not deliver a reply, or a refusal, made under an earlier account or pin", async () => {
    let release!: (value: unknown) => void, fail!: (error: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const late = readCloudPrDirect(id, "pr", 7);
    await Promise.resolve();
    f.stamp = "s2";
    release({ pr, checks });
    await expect(late).rejects.toThrow(/changed/);
    f.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const refused = readCloudPrDirect(id, "pr", 7);
    await Promise.resolve();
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
    await Promise.resolve();
    // Settings confirms the same healthy App again (a new generation); the old read's refusal arrives afterwards.
    f.generation = "b".repeat(64);
    fail(declined());
    await expect(late).rejects.toThrow(/changed/);
    expect(server).not.toHaveBeenCalled();
    f.invoke.mockResolvedValue({ pr, checks });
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
    f.invoke.mockRejectedValueOnce(declined());
    await expect(readCloudPr(id, "checks", 7, server)).rejects.toThrow(/changed/);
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

describe("Review's parts read on this Mac", () => {
  const commits = [{ sha: "1".repeat(40) }], timeline = [{ kind: "review", id: 1 }], inline = { headSha: "a".repeat(40), baseSha: "b".repeat(40), threads: [] };

  it("asks main once for everything a Review refresh asks in the same task, and never the control plane", async () => {
    f.invoke.mockResolvedValue({ pr, checks, commits, timeline, declined: [] });
    const server = vi.fn(async () => null);
    const reads = await Promise.all([readCloudPr(id, "pr", 7, server), readCloudPr(id, "checks", 7, server),
      readCloudPr(id, "commits", 7, server), readCloudPr(id, "timeline", 7, server)]);
    expect(reads).toEqual([pr, checks, commits, timeline]);
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(f.invoke.mock.calls[0]![1]).toMatchObject({ prNumber: 7, parts: ["status", "commits", "timeline"] });
    expect(CloudPrStatusRequestSchema.safeParse(f.invoke.mock.calls[0]![1]).success).toBe(true);
    expect(server).not.toHaveBeenCalled();
  });

  it("reads the inline review on its own, and joins a sent read only for a part it asks for", async () => {
    let release!: (value: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const status = readCloudPrDirect(id, "pr", 7);
    await Promise.resolve(); await Promise.resolve();
    f.invoke.mockResolvedValueOnce({ inline, declined: [] });
    const threads = readCloudPrDirect(id, "inline", 7);
    const checked = readCloudPrDirect(id, "checks", 7);
    await expect(threads).resolves.toEqual(inline);
    release({ pr, checks, declined: [] });
    await expect(Promise.all([status, checked])).resolves.toEqual([pr, checks]);
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(f.invoke.mock.calls[1]![1]).toMatchObject({ parts: ["inline"] });
  });

  it("reads only a declined part through the control plane, and keeps reading it there for a while", async () => {
    f.invoke.mockResolvedValue({ pr, checks, commits, declined: ["timeline"] });
    const server = vi.fn(async () => [{ kind: "comment", id: 2, from: "server" }]);
    const [, fromServer] = await Promise.all([readCloudPr(id, "commits", 7, server), readCloudPr(id, "timeline", 7, server)]);
    expect(fromServer).toEqual([{ kind: "comment", id: 2, from: "server" }]);
    expect(server).toHaveBeenCalledOnce();
    expect(readCloudPrDirect(id, "timeline", 7)).toBeNull();
    await expect(readCloudPrDirect(id, "commits", 7)).resolves.toEqual(commits);
  });

  it("discards a reply or refusal for Review's parts made under an earlier account, and starts no server read", async () => {
    let release!: (value: unknown) => void, fail!: (error: unknown) => void;
    const server = vi.fn(async () => []);
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const late = readCloudPr(id, "timeline", 7, server);
    await Promise.resolve();
    f.stamp = "s2";
    release({ timeline, declined: [] });
    await expect(late).rejects.toThrow(/changed/);
    f.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const refused = readCloudPr(id, "inline", 7, server);
    await Promise.resolve();
    f.generation = "b".repeat(64);
    fail(declined());
    await expect(refused).rejects.toThrow(/changed/);
    expect(server).not.toHaveBeenCalled();
  });
});

describe("finding a workspace repository's PR on this Mac", () => {
  const found = { number: 42, url: "https://github.com/withso/project/pull/42", state: "ready" };

  it("names only the workspace (and the catalog's pin as a hint), shares a lookup in flight, and passes main's schema", async () => {
    f.invoke.mockResolvedValue(found);
    const [a, b] = await Promise.all([discoverCloudPr(id), discoverCloudPr(id)]);
    expect([a, b]).toEqual([found, found]);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith("cloud_pr_discover", { ...target, expected: { repositoryId: "4242", branch: "feature" },
      hint: { connection: "s1", checkout: "1", generation: "a".repeat(64) } });
    expect(CloudPrDiscoverRequestSchema.safeParse(f.invoke.mock.calls[0]![1]).success).toBe(true);
  });

  it("treats a decline main answers as a reply as a decline, not as no pull request", async () => {
    f.invoke.mockResolvedValueOnce({ declined: true });
    await expect(discoverCloudPr(id)).rejects.toMatchObject({ code: "MAC_READ_UNAVAILABLE" });
    expect(discoverCloudPr(id)).toBeNull();
  });

  it("after main declines, leaves the lookup to the control plane for a while, under that lifetime only", async () => {
    f.invoke.mockRejectedValueOnce(declined());
    await expect(discoverCloudPr(id)).rejects.toMatchObject({ code: "MAC_READ_UNAVAILABLE" });
    expect(discoverCloudPr(id)).toBeNull();
    f.stamp = "s2";
    f.invoke.mockResolvedValue(null);
    await expect(discoverCloudPr(id)).resolves.toBeNull();
  });

  it("does not deliver a lookup or refusal made under an earlier account", async () => {
    let release!: (value: unknown) => void, fail!: (error: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const late = discoverCloudPr(id);
    f.stamp = "s2"; release(found);
    await expect(late).rejects.toThrow(/changed/);
    f.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const refused = discoverCloudPr(id);
    f.stamp = "s3"; fail(declined());
    await expect(refused).rejects.toThrow(/changed/);
    f.stamp = "s3"; f.invoke.mockResolvedValue(null);
    await expect(discoverCloudPr(id)).resolves.toBeNull();
  });
});

describe("a cloud PR's Review diff read on this Mac", () => {
  const diff = { headSha: "a".repeat(40), baseSha: "b".repeat(40), patch: "diff --git a/x b/x\n" };
  it("reads it on this Mac, naming only the workspace and PR, with the catalog's pin as a hint", async () => {
    f.invoke.mockResolvedValue(diff);
    const server = vi.fn(() => Promise.resolve(diff));
    await expect(readCloudPrReviewDiff(id, 7, server)).resolves.toEqual(diff);
    expect(server).not.toHaveBeenCalled();
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith("cloud_pr_review_diff", { ...target, prNumber: 7,
      expected: { repositoryId: "4242", branch: "feature" }, hint: { connection: "s1", checkout: "1", generation: "a".repeat(64) } });
    expect(CloudPrStatusRequestSchema.safeParse(f.invoke.mock.calls[0]![1]).success).toBe(true);
  });

  it("after main declines, reads through the control plane for a while, under that lifetime only", async () => {
    f.invoke.mockResolvedValueOnce({ declined: true });
    const server = vi.fn(() => Promise.resolve(diff));
    await expect(readCloudPrReviewDiff(id, 7, server)).resolves.toEqual(diff);
    await expect(readCloudPrReviewDiff(id, 7, server)).resolves.toEqual(diff);
    expect(f.invoke).toHaveBeenCalledOnce(); expect(server).toHaveBeenCalledTimes(2);
    f.stamp = "s2"; f.invoke.mockResolvedValue(diff);
    await readCloudPrReviewDiff(id, 7, server);
    expect(f.invoke).toHaveBeenCalledTimes(2); expect(server).toHaveBeenCalledTimes(2);
    f.invoke.mockRejectedValueOnce(declined());
    await expect(readCloudPrReviewDiff(id, 8, server)).resolves.toEqual(diff);
    expect(server).toHaveBeenCalledTimes(3);
  });

  it("does not deliver a diff, or start a fallback, under an earlier account or pin", async () => {
    let release!: (value: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const server = vi.fn(() => Promise.resolve(diff));
    const late = readCloudPrReviewDiff(id, 7, server);
    f.stamp = "s2"; release({ declined: true });
    await expect(late).rejects.toThrow(/changed/);
    expect(server).not.toHaveBeenCalled();
  });

  it("reads through the control plane without a catalog pin, and answers null only where that route has none", async () => {
    f.pin.mockReturnValue(null);
    await expect(readCloudPrReviewDiff(id, 7, () => Promise.resolve(diff))).resolves.toEqual(diff);
    expect(readCloudPrReviewDiff(id, 7, () => null)).toBeNull();
    expect(f.invoke).not.toHaveBeenCalled();
  });
});

describe("the census of PR reads that still reach the control plane", () => {
  const counted = () => vi.mocked(cloudRequestCensus.prRead).mock.calls.map(([part, reason]) => `${part}.${reason}`);
  beforeEach(() => { vi.spyOn(cloudRequestCensus, "prRead").mockImplementation(() => {}).mockClear(); });

  it("names the part and why: main declined, declined within the minute, or not readable on this Mac", async () => {
    f.invoke.mockRejectedValueOnce(declined());
    await expect(readCloudPr(id, "pr", 7, () => Promise.resolve("server"))).resolves.toBe("server");
    await expect(readCloudPr(id, "checks", 7, () => Promise.resolve("server"))).resolves.toBe("server");
    f.invoke.mockResolvedValueOnce({ declined: ["inline"] });
    await expect(readCloudPr(id, "inline", 7, () => Promise.resolve("server"))).resolves.toBe("server");
    f.pin.mockReturnValue(null);
    await expect(readCloudPr(id, "commits", 7, () => Promise.resolve("server"))).resolves.toBe("server");
    expect(counted()).toEqual(["status.declined", "status.declined_recently", "inline.declined", "commits.not_readable"]);
  });

  it("counts nothing a Mac read answers, nor a fallback that sends no request", async () => {
    f.invoke.mockResolvedValue({ pr, checks });
    await readCloudPr(id, "pr", 7, () => Promise.resolve("server"));
    f.route.mockReturnValue(null);
    expect(readCloudPr("/Users/me/repo", "pr", 7, () => null)).toBeNull();
    expect(counted()).toEqual([]);
  });

  it("counts a Review diff read through Zeros after main declines it", async () => {
    f.invoke.mockResolvedValueOnce({ declined: true });
    await expect(readCloudPrReviewDiff(id, 7, () => Promise.resolve("server"))).resolves.toBe("server");
    await expect(readCloudPrReviewDiff(id, 7, () => Promise.resolve("server"))).resolves.toBe("server");
    f.pin.mockReturnValue(null);
    await expect(readCloudPrReviewDiff(id, 7, () => Promise.resolve("server"))).resolves.toBe("server");
    expect(counted()).toEqual(["diff.declined", "diff.declined_recently", "diff.not_readable"]);
  });
});

describe("one refresh per push", () => {
  const H1 = "1".repeat(40), H2 = "2".repeat(40);
  const atHead = (headSha: string) => ({ number: 7, headSha });
  /** One Review refresh: every part, each read on this Mac or, when main declines, through the control plane. */
  const refresh = (server: (part: string) => Promise<unknown>) => Promise.all((["pr", "checks", "commits", "timeline"] as const)
    .map(part => readCloudPr(id, part, 7, () => server(part))));
  const declinedServer = () => {
    f.invoke.mockRejectedValue(declined());
    return vi.fn(async (part: string) => part === "pr" ? atHead(f.head ?? H1) : part === "checks" ? checks : []);
  };

  it("signals that move only the catalog (its document re-reads), seconds apart, read the PR once", async () => {
    const server = declinedServer();
    f.head = H1;
    await refresh(server);
    expect(server).toHaveBeenCalledTimes(4);
    for (const checkout of ["2", "3"]) { f.checkout = checkout; await refresh(server); }
    expect(server).toHaveBeenCalledTimes(4);
  });

  // R11-3: an agent commits (Review reads) and pushes seconds later; the push's ref notice arrives before the
  // catalog's head moves, so the read from before the push was reused and Review showed the old commits.
  it("a ref notice after the settled read reads again, though the catalog's head has not moved yet", async () => {
    const server = declinedServer();
    f.head = H1;
    await refresh(server);
    f.refs = 1; f.checkout = "2";
    await refresh(server);
    expect(server).toHaveBeenCalledTimes(8);
    // A later signal of the same push that moves only the catalog shares the read made after the notice.
    f.checkout = "3";
    await refresh(server);
    expect(server).toHaveBeenCalledTimes(8);
  });

  it("the same holds for reads this Mac makes itself, and every surface shares them", async () => {
    f.head = H1;
    f.invoke.mockImplementation(async (_command: string, args: { parts?: string[] }) =>
      ({ pr: atHead(H1), checks, commits: [], timeline: [], ...(args.parts ? {} : {}) }));
    await refresh(async () => { throw new Error("not used"); });
    const calls = f.invoke.mock.calls.length;
    f.checkout = "2";
    await readCloudPr(id, "pr", 7, () => null);
    await readCloudPr(id, "checks", 7, () => null);
    expect(f.invoke).toHaveBeenCalledTimes(calls);
  });

  it("reads again when the catalog's head is not the one the PR read saw (an unpushed or newer commit)", async () => {
    const server = declinedServer();
    f.head = H1;
    await refresh(server);
    f.head = H2; f.checkout = "2";
    await refresh(server);
    expect(server).toHaveBeenCalledTimes(8);
    // Without a catalog head nothing is reused.
    f.head = null; f.checkout = "3";
    await refresh(server);
    expect(server).toHaveBeenCalledTimes(12);
  });

  it("reads again after a write, a connection or account change, or once the reuse window has passed", async () => {
    vi.useFakeTimers();
    const server = declinedServer();
    f.head = H1;
    await refresh(server);
    f.writes = 1; f.checkout = "2"; await refresh(server);
    expect(server).toHaveBeenCalledTimes(8);
    f.stamp = "s2"; await refresh(server);
    expect(server).toHaveBeenCalledTimes(12);
    vi.advanceTimersByTime(10_001); f.checkout = "3"; await refresh(server);
    expect(server).toHaveBeenCalledTimes(16);
  });

  it("a part read before the PR read that saw this head is not reused for it", async () => {
    const server = declinedServer();
    f.head = H1;
    await readCloudPr(id, "checks", 7, () => server("checks"));
    await readCloudPr(id, "pr", 7, () => server("pr"));
    f.checkout = "2";
    await readCloudPr(id, "checks", 7, () => server("checks"));
    expect(server.mock.calls.map(([part]) => part)).toEqual(["checks", "pr", "checks"]);
  });

  it("an explicit refresh or a poll, under an unchanged lifetime, reads again", async () => {
    const server = declinedServer();
    f.head = H1;
    await refresh(server);
    await refresh(server);
    expect(server).toHaveBeenCalledTimes(8);
  });

  it("a Local workspace's reads are never reused (no cloud route)", async () => {
    f.route.mockReturnValue(null);
    f.head = H1;
    const local = vi.fn(() => Promise.resolve(atHead(H1)));
    await readCloudPr("/Users/me/repo", "pr", 7, local);
    await readCloudPr("/Users/me/repo", "pr", 7, local);
    expect(local).toHaveBeenCalledTimes(2);
  });

  it("a failed read is never reused", async () => {
    f.invoke.mockRejectedValue(declined());
    f.head = H1;
    const failing = vi.fn(async () => { throw new Error("unavailable"); });
    await expect(readCloudPr(id, "pr", 7, failing)).rejects.toThrow("unavailable");
    await expect(readCloudPr(id, "pr", 7, failing)).rejects.toThrow("unavailable");
    expect(failing).toHaveBeenCalledTimes(2);
  });
});

// R11-2: "Couldn't load the review." on every open of two workspaces, while the control plane's PR routes answered.
// A GitHub error on this Mac's read now reads that part once through Zeros, as a decline does.
describe("a GitHub error on this Mac's read", () => {
  const unavailable = () => Object.assign(new Error("GitHub could not be reached. Try again."), { code: "GITHUB_API_ERROR" });
  const limited = () => Object.assign(new Error("GitHub's rate limit was reached."), { code: "GITHUB_RATE_LIMITED" });
  const counted = () => vi.mocked(cloudRequestCensus.prRead).mock.calls.map(([part, reason]) => `${part}.${reason}`);
  beforeEach(() => { vi.spyOn(cloudRequestCensus, "prRead").mockImplementation(() => {}).mockClear(); });

  it("reads that part once through Zeros, keeps reading it there for a while, and counts why", async () => {
    f.invoke.mockRejectedValueOnce(unavailable());
    const server = vi.fn(async () => ({ number: 7, from: "server" }));
    await expect(readCloudPr(id, "pr", 7, server)).resolves.toEqual({ number: 7, from: "server" });
    expect(server).toHaveBeenCalledOnce();
    expect(readCloudPrDirect(id, "pr", 7)).toBeNull();
    expect(counted()).toEqual(["status.github_error"]);
  });

  it("shows the error only when the read through Zeros fails too", async () => {
    f.invoke.mockRejectedValueOnce(unavailable());
    const failing = vi.fn(async () => { throw Object.assign(new Error("Zeros failed"), { code: "CONTROL_PLANE_UNAVAILABLE" }); });
    await expect(readCloudPr(id, "commits", 7, failing)).rejects.toMatchObject({ code: "CONTROL_PLANE_UNAVAILABLE" });
    expect(failing).toHaveBeenCalledOnce();
  });

  it("a rate limit keeps its own error and never reads through Zeros", async () => {
    f.invoke.mockRejectedValueOnce(limited());
    const server = vi.fn(async () => pr);
    await expect(readCloudPr(id, "pr", 7, server)).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED" });
    expect(server).not.toHaveBeenCalled();
  });

  it("an error under an earlier account or pin starts no read through Zeros", async () => {
    let fail!: (error: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const server = vi.fn(async () => pr);
    const late = readCloudPr(id, "pr", 7, server);
    await Promise.resolve();
    f.stamp = "s2";
    fail(unavailable());
    await expect(late).rejects.toThrow(/changed/);
    expect(server).not.toHaveBeenCalled();
  });

  it("keeps the parts main answered and reads only the failed ones through Zeros; a failed rate-limited part stays an error", async () => {
    const commits = [{ sha: "1".repeat(40) }];
    f.invoke.mockResolvedValueOnce({ pr, checks, commits, declined: [],
      failed: { parts: ["timeline"], code: "GITHUB_API_ERROR", message: "GitHub could not be reached. Try again." } });
    const server = vi.fn(async () => [{ kind: "comment", id: 2, from: "server" }]);
    const reads = await Promise.all([readCloudPr(id, "pr", 7, server), readCloudPr(id, "commits", 7, server),
      readCloudPr(id, "timeline", 7, server)]);
    expect(reads).toEqual([pr, commits, [{ kind: "comment", id: 2, from: "server" }]]);
    expect(server).toHaveBeenCalledOnce();
    expect(counted()).toEqual(["timeline.github_error"]);
    resetCloudPrDirect(); server.mockClear();
    f.invoke.mockResolvedValueOnce({ pr, checks, declined: [],
      failed: { parts: ["inline"], code: "GITHUB_RATE_LIMITED", message: "GitHub's rate limit was reached." } });
    const [status, inline] = await Promise.allSettled([readCloudPr(id, "pr", 7, server), readCloudPr(id, "inline", 7, server)]);
    expect(status).toEqual({ status: "fulfilled", value: pr });
    expect(inline).toMatchObject({ status: "rejected", reason: { code: "GITHUB_RATE_LIMITED", message: "GitHub's rate limit was reached." } });
    expect(server).not.toHaveBeenCalled();
  });

  it("leaves a Local workspace's reads to its own engine, untouched", () => {
    f.route.mockReturnValue(null);
    f.invoke.mockRejectedValue(unavailable());
    expect(readCloudPr("/Users/me/repo", "pr", 7, () => null)).toBeNull();
    expect(readCloudPrReviewDiff("/Users/me/repo", 7, () => null)).toBeNull();
    expect(f.invoke).not.toHaveBeenCalled();
    expect(counted()).toEqual([]);
  });

  it("reads the Review diff once through Zeros after a GitHub error", async () => {
    const diff = { headSha: "a".repeat(40), baseSha: "b".repeat(40), patch: "" };
    f.invoke.mockRejectedValueOnce(unavailable());
    const server = vi.fn(() => Promise.resolve(diff));
    await expect(readCloudPrReviewDiff(id, 7, server)).resolves.toEqual(diff);
    expect(server).toHaveBeenCalledOnce();
    f.invoke.mockRejectedValueOnce(limited());
    await expect(readCloudPrReviewDiff(id, 8, server)).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED" });
    expect(server).toHaveBeenCalledOnce();
    expect(counted()).toEqual(["diff.github_error"]);
  });
});

describe("a Review diff GitHub cannot produce", () => {
  const H = "a".repeat(40), B = "b".repeat(40);
  const unproducible = (category = "too_large", headSha = H, baseSha = B) => ({ unavailable: category, headSha, baseSha });
  const counted = () => vi.mocked(cloudRequestCensus.prRead).mock.calls.map(([part, reason]) => `${part}.${reason}`);
  beforeEach(() => { vi.spyOn(cloudRequestCensus, "prRead").mockImplementation(() => {}).mockClear(); });

  it("fails with its category, reads nothing through Zeros, and is not read again for the same revision", async () => {
    f.invoke.mockResolvedValue(unproducible());
    const server = vi.fn(async () => ({ headSha: H, baseSha: B, patch: "" }));
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE", category: "too_large",
      message: "GitHub reports this pull request's diff is too large." });
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE", category: "too_large" });
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(server).not.toHaveBeenCalled();
    expect(counted()).toEqual(["diff.permanent", "diff.permanent"]);
    f.invoke.mockResolvedValue(unproducible("anything else"));
    await expect(readCloudPrReviewDiff(id, 8, server)).rejects.toMatchObject({ category: "diff_unavailable",
      message: "GitHub can't produce this pull request's diff." });
  });

  it("reads again for a new head, and once the PR's base moves", async () => {
    f.invoke.mockResolvedValue(unproducible());
    const server = vi.fn(async () => ({ headSha: H, baseSha: B, patch: "" }));
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE" });
    f.checkout = "2";
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE" });
    expect(f.invoke).toHaveBeenCalledTimes(2);
    // The same revision as the PR's status reports it keeps the failure; a new base reads the diff again.
    f.invoke.mockResolvedValueOnce({ pr: { number: 7, headSha: H, baseSha: B }, checks });
    await readCloudPr(id, "pr", 7, () => null);
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE" });
    expect(f.invoke).toHaveBeenCalledTimes(3);
    f.invoke.mockResolvedValueOnce({ pr: { number: 7, headSha: H, baseSha: "c".repeat(40) }, checks });
    await readCloudPr(id, "pr", 7, () => null);
    f.invoke.mockResolvedValueOnce(unproducible("too_large", H, "c".repeat(40)));
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE" });
    expect(f.invoke).toHaveBeenCalledTimes(5);
    expect(server).not.toHaveBeenCalled();
  });

  it("reads again once the inline review reports a new base before the PR's status does", async () => {
    f.invoke.mockResolvedValue(unproducible());
    const server = vi.fn(async () => ({ headSha: H, baseSha: B, patch: "" }));
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE" });
    const C = "c".repeat(40);
    f.invoke.mockResolvedValueOnce({ inline: { headSha: H, baseSha: C, threads: [] } });
    await readCloudPr(id, "inline", 7, () => null);
    f.invoke.mockResolvedValueOnce({ headSha: H, baseSha: C, patch: "diff" });
    await expect(readCloudPrReviewDiff(id, 7, server)).resolves.toMatchObject({ baseSha: C, patch: "diff" });
    expect(f.invoke).toHaveBeenCalledTimes(3);
    // The PR's status reporting the same base afterwards keeps the diff that was read.
    f.invoke.mockResolvedValueOnce({ pr: { number: 7, headSha: H, baseSha: C }, checks });
    await readCloudPr(id, "pr", 7, () => null);
    expect(server).not.toHaveBeenCalled();
  });

  it("reads once more on an explicit retry, asking main to read past its own memory of it", async () => {
    f.invoke.mockResolvedValue(unproducible());
    const server = vi.fn(async () => ({ headSha: H, baseSha: B, patch: "" }));
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE" });
    retryCloudPrReviewDiff(id, 7);
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE" });
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE" });
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(f.invoke.mock.calls[0]![1]).not.toHaveProperty("retry");
    expect(f.invoke.mock.calls[1]![1]).toMatchObject({ retry: true });
    expect(CloudPrStatusRequestSchema.safeParse(f.invoke.mock.calls[1]![1]).success).toBe(true);
    expect(server).not.toHaveBeenCalled();
    f.invoke.mockResolvedValue({ headSha: H, baseSha: B, patch: "diff" });
    retryCloudPrReviewDiff(id, 7);
    await expect(readCloudPrReviewDiff(id, 7, server)).resolves.toMatchObject({ patch: "diff" });
  });

  it("remembers the control plane's github_diff_unavailable, and stops asking it within the minute after a decline", async () => {
    f.invoke.mockResolvedValue({ declined: true });
    const refusal = () => Object.assign(new Error("GitHub cannot show this pull request's diff."), { status: 422,
      code: "github_diff_unavailable", details: { reason: "too_large" } });
    const server = vi.fn(async () => { throw refusal(); });
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE", category: "too_large",
      message: "GitHub reports this pull request's diff is too large." });
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE", category: "too_large" });
    expect(server).toHaveBeenCalledOnce();
    expect(counted()).toEqual(["diff.declined", "diff.permanent"]);
  });

  it("names the control plane's github_diff_unavailable when this Mac reads only through Zeros", async () => {
    f.pin.mockReturnValue(null);
    const refusal = (reason: unknown) => Object.assign(new Error("GitHub cannot show this pull request's diff."), { status: 422,
      code: "github_diff_unavailable", details: { reason } });
    await expect(readCloudPrReviewDiff(id, 7, async () => { throw refusal("too_large"); }))
      .rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE", category: "too_large" });
    await expect(readCloudPrReviewDiff(id, 8, async () => { throw refusal("other"); }))
      .rejects.toMatchObject({ code: "GITHUB_DIFF_UNAVAILABLE", category: "diff_unavailable" });
    const other = Object.assign(new Error("unavailable"), { status: 503, code: "cloud_workspace_unavailable" });
    await expect(readCloudPrReviewDiff(id, 9, async () => { throw other; })).rejects.toBe(other);
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("keeps a transient GitHub error on its one read through Zeros", async () => {
    f.invoke.mockRejectedValue(Object.assign(new Error("GitHub could not be reached. Try again."), { code: "GITHUB_API_ERROR" }));
    const server = vi.fn(async () => { throw Object.assign(new Error("unavailable"), { status: 503, code: "cloud_workspace_unavailable" }); });
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "cloud_workspace_unavailable" });
    await expect(readCloudPrReviewDiff(id, 7, server)).rejects.toMatchObject({ code: "cloud_workspace_unavailable" });
    expect(server).toHaveBeenCalledTimes(2);
    expect(counted()).toEqual(["diff.github_error", "diff.declined_recently"]);
  });
});
