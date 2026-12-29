import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitError } from "../errors";
import type { PrCheck } from "../github";
import { prCheckCounts } from "../pr-check-counts";
import type { PullRequestReading } from "../pull-request-batch";
import { PullRequestWatch, type FailedChecksNotice, type WatchedWorkspace } from "../pull-request-watch";

const START = Date.parse("2026-01-01T12:00:00Z");
const MINUTE = 60_000;
const sha = (letter: string) => letter.repeat(40);

type Reading = PullRequestReading;
const check = (name: string, conclusion: string | null, extra: Partial<PrCheck> = {}): PrCheck => ({
  name, status: conclusion ? "completed" : "in_progress", conclusion, detailsUrl: null, startedAt: null, completedAt: null, required: false, ...extra,
});
function reading(number: number, checks: PrCheck[], extra: Partial<Reading["pr"]> = {}, rest: Partial<Omit<Reading, "pr" | "checks">> = {}, repo = "o/r"): Reading {
  return {
    pr: { number, url: `https://github.com/${repo}/pull/${number}`, title: `PR ${number}`, state: "ready", headSha: sha("a"), baseBranch: "main",
      mergeableState: "blocked", isMergeable: true, mergedAt: null, reviewDecision: "review_required", ...extra },
    checks: { checks, deployments: [], ...prCheckCounts(checks) },
    failedAt: new Map(checks.flatMap((row) => row.conclusion ? [[row.name, Date.now()] as [string, number]] : [])),
    ...rest,
  };
}
const workspace = (id: string, prNumber: number | null, repo = "o/r"): WatchedWorkspace => ({
  id, branch: `branch-${id}`, path: `/work/${id}`, repoRoot: "/repo", prNumber, prState: prNumber ? "ready" : null, prTitle: prNumber ? `PR ${prNumber}` : null,
  prUrl: prNumber ? `https://github.com/${repo}/pull/${prNumber}` : null,
} as WatchedWorkspace);

function harness(workspaces: WatchedWorkspace[]) {
  const state = {
    workspaces, connection: 1 as number | null, answers: new Map<string, () => Reading>(), failure: null as Error | null,
    requestsPerRead: 1, pushed: new Map<string, string>(), names: new Set<string>() as ReadonlySet<string> | null, told: new Map<string, string>(),
    limits: {} as ReturnType<ConstructorParameters<typeof PullRequestWatch>[0]["limits"]>,
  };
  const read = vi.fn(async ({ owner, repo, numbers }: { owner: string; repo: string; numbers: readonly number[] }) => {
    if (state.failure) throw state.failure;
    return new Map(numbers.flatMap((number) => {
      const answer = state.answers.get(`${owner}/${repo}#${number}`);
      return answer ? [[number, answer()] as [number, Reading]] : [];
    }));
  });
  const discover = vi.fn(async (_id: string, _head: string) => {});
  const requiredNames = vi.fn(async () => state.names);
  const notices: FailedChecksNotice[] = [], changed: string[][] = [], log: string[] = [];
  const record = vi.fn((row: WatchedWorkspace, pr: Reading["pr"]) => {
    const differs = row.prState !== pr.state; row.prState = pr.state; return differs;
  });
  const make = () => new PullRequestWatch({
    workspaces: () => state.workspaces, connection: () => state.connection, read, requiredNames, discover,
    pushedHead: async (row) => state.pushed.get(row.id) ?? null,
    record, rowsChanged: vi.fn(),
    toldCommit: (id) => state.told.get(id) ?? null, tellCommit: (id, commit) => { state.told.set(id, commit); },
    count: async (counter, run) => { const before = read.mock.calls.length; try { return await run(); } finally { counter.requests += (read.mock.calls.length - before) * state.requestsPerRead; } },
    limits: () => state.limits, clockOffset: () => 0,
    notify: (notice) => { notices.push(notice); }, changed: (ids) => { changed.push(ids); }, log: (line) => { log.push(line); },
  });
  const answer = (number: number, checks: PrCheck[], extra: Partial<Reading["pr"]> = {}, rest: Partial<Omit<Reading, "pr" | "checks">> = {}, repo = "o/r") =>
    state.answers.set(`${repo}#${number}`, () => reading(number, checks, extra, rest, repo));
  return { state, read, discover, requiredNames, notices, changed, record, log, make, answer };
}
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * MINUTE);

let watch: PullRequestWatch | undefined;
beforeEach(() => { vi.useFakeTimers({ now: START }); });
afterEach(() => { watch?.stop(); watch = undefined; vi.useRealTimers(); });

describe("when GitHub is asked", () => {
  it("looks once at every open pull request, then every two minutes only where checks still run", async () => {
    const h = harness([workspace("a", 1), workspace("b", 2), workspace("c", 3)]);
    h.answer(1, [check("test", null)]);
    h.answer(2, [check("test", "success")]);
    h.answer(3, [check("test", "success")]);
    h.state.workspaces[2]!.prState = "merged";
    (watch = h.make()).start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.read.mock.calls.map(([request]) => request)).toEqual([{ owner: "o", repo: "r", numbers: [1, 2] }]);
    await minutes(2);
    await minutes(2);
    expect(h.read.mock.calls.slice(1).map(([request]) => request.numbers)).toEqual([[1], [1]]);
    h.answer(1, [check("test", "success")]);
    await minutes(2);
    h.read.mockClear();
    await minutes(60);
    expect(h.read).not.toHaveBeenCalled();
  });

  it("waits for a check that needs approval and for a required one that hasn't reported", async () => {
    const h = harness([workspace("a", 1), workspace("b", 2)]);
    h.answer(1, [check("deploy", null, { status: "waiting" })]);
    h.answer(2, [check("lint", "success", { required: true })], { reviewDecision: null });
    h.state.names = new Set(["lint", "e2e"]);
    (watch = h.make()).start();
    await minutes(5);
    expect(h.read.mock.calls.map(([request]) => request.numbers)).toEqual([[1, 2], [1, 2], [1, 2]]);
  });

  it("gives a new commit without any check three looks, then rests", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, []);
    (watch = h.make()).start();
    await minutes(30);
    expect(h.read).toHaveBeenCalledTimes(3);
  });

  it("uses the window's own read instead of asking again", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", null)]);
    (watch = h.make()).start();
    await minutes(1);
    h.read.mockClear();
    for (let at = 0; at < 10; at++) {
      watch.observeWindowRead({ owner: "o", repo: "r", readAt: Date.now(), ...reading(1, [check("test", null)]) } as never);
      await minutes(1);
    }
    expect(h.read).not.toHaveBeenCalled();
    await minutes(3);
    expect(h.read).toHaveBeenCalled();
  });

  it("looks again after a turn that pushed a new commit, and not after one that didn't", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", "success")]);
    h.state.pushed.set("a", sha("a"));
    (watch = h.make()).start();
    await minutes(1);
    h.read.mockClear();
    watch.turnEnded("a");
    await minutes(5);
    expect(h.read).not.toHaveBeenCalled();
    h.state.pushed.set("a", sha("b"));
    h.answer(1, [check("test", null)], { headSha: sha("b") });
    watch.turnEnded("a");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.discover).not.toHaveBeenCalled();
  });

  it("finds a pull request the agent opened, also in a later turn than the one that pushed", async () => {
    const h = harness([workspace("a", null)]);
    (watch = h.make()).start();
    await minutes(1);
    watch.turnEnded("a");
    await minutes(1);
    expect(h.discover).not.toHaveBeenCalled();
    h.state.pushed.set("a", sha("a"));
    watch.turnEnded("a");
    await minutes(10);
    expect(h.discover.mock.calls).toEqual([["a", sha("a")]]);
    // A moved branch alone (a fetch, another window) is no turn of this workspace.
    watch.branchMoved(["a"]);
    await minutes(1);
    expect(h.discover).toHaveBeenCalledTimes(1);
    h.discover.mockImplementation(async (id) => { h.state.workspaces = [workspace(id, 9)]; });
    h.answer(9, [check("test", null)]);
    watch.turnEnded("a");
    await minutes(1);
    expect(h.discover).toHaveBeenCalledTimes(2);
    expect(h.read.mock.calls.map(([request]) => request.numbers)).toEqual([[9]]);
    watch.turnEnded("a");
    await minutes(1);
    expect(h.discover).toHaveBeenCalledTimes(2);
  });

  it("looks once at everything open after the computer slept", async () => {
    const h = harness([workspace("a", 1), workspace("b", 2)]);
    h.answer(1, [check("test", "success")]);
    h.answer(2, [check("test", "success")]);
    (watch = h.make()).start();
    await minutes(3);
    h.read.mockClear();
    vi.setSystemTime(Date.now() + 8 * 60 * MINUTE);
    await minutes(2);
    expect(h.read.mock.calls.map(([request]) => request.numbers)).toEqual([[1, 2]]);
    await minutes(20);
    expect(h.read).toHaveBeenCalledTimes(1);
  });
});

describe("staying inside GitHub's limits", () => {
  const running = (count: number) => {
    const h = harness(Array.from({ length: count }, (_, at) => workspace(`w${at}`, at + 1)));
    for (let at = 1; at <= count; at++) h.answer(at, [check("test", null)]);
    return h;
  };
  const left = (share: number, resetAt = START + 50 * MINUTE) => ({ graphql: { limit: 5_000, remaining: 5_000 * share, resetAt } });

  it.each([[0.5, 15], [0.35, 8], [0.15, 4]])("with %f of the limit left, looks %i times in half an hour", async (share, looks) => {
    const h = running(1);
    h.state.limits = left(share);
    (watch = h.make()).start();
    await minutes(30);
    expect(h.read).toHaveBeenCalledTimes(looks);
  });

  it("stops below a tenth until GitHub starts counting anew", async () => {
    const h = running(1);
    (watch = h.make()).start();
    await minutes(1);
    h.state.limits = left(0.05);
    await minutes(4);
    h.read.mockClear();
    await minutes(40);
    expect(h.read).not.toHaveBeenCalled();
    await minutes(10);
    expect(h.read).toHaveBeenCalled();
  });

  it("stops when GitHub refuses for the limit until it counts anew", async () => {
    const h = running(1);
    h.state.failure = new GitError({ code: "GITHUB_RATE_LIMITED", message: "limited", context: { rateLimitResetAt: new Date(START + 30 * MINUTE).toISOString() } });
    (watch = h.make()).start();
    await minutes(29);
    expect(h.read).toHaveBeenCalledTimes(1);
    h.state.failure = null;
    await minutes(3);
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it("spreads looks that need several requests each over a thousand an hour", async () => {
    const h = running(40);
    h.state.requestsPerRead = 160;
    (watch = h.make()).start();
    await minutes(60);
    expect(h.read.mock.calls.length * 160).toBeLessThanOrEqual(1_000 + 160);
    expect(h.read.mock.calls.length).toBeGreaterThanOrEqual(6);
  });

  it("counts a lookup into the same thousand", async () => {
    const h = harness([workspace("a", null)]);
    h.state.pushed.set("a", sha("a"));
    const make = h.make;
    (watch = make()).start();
    h.discover.mockImplementation(async () => { await h.read({ owner: "x", repo: "x", numbers: [] }); });
    h.state.requestsPerRead = 100;
    watch.turnEnded("a");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.discover).toHaveBeenCalledTimes(1);
    h.state.pushed.set("a", sha("b"));
    watch.turnEnded("a");
    await minutes(5);
    expect(h.discover).toHaveBeenCalledTimes(1);
    await minutes(2);
    expect(h.discover).toHaveBeenCalledTimes(2);
  });

  it("says in one line without names what a round took and what is left", async () => {
    const h = running(2);
    h.state.limits = left(0.8);
    (watch = h.make()).start();
    await minutes(1);
    expect(h.log).toEqual(["round requests=1 pull_requests=2 points_left=4000/5000"]);
  });
});

describe("stopping quietly", () => {
  it("asks nothing while signed out or without the desktop, and starts again when that changes", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", null)]);
    h.state.connection = null;
    (watch = h.make()).start();
    await minutes(30);
    expect(h.read).not.toHaveBeenCalled();
    h.state.connection = 2;
    watch.connectionChanged();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it("asks nothing more with a rejected connection until there is another one", async () => {
    const h = harness([workspace("a", 1)]);
    h.state.failure = new GitError({ code: "NOT_AUTHENTICATED", message: "no" });
    (watch = h.make()).start();
    await minutes(60);
    expect(h.read).toHaveBeenCalledTimes(1);
    h.state.failure = null;
    h.state.connection = 2;
    h.answer(1, [check("test", null)]);
    await minutes(2);
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it("doesn't hold an old connection's refusal against the new one", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", null)]);
    let refuse!: () => void;
    h.read.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { refuse = resolve; });
      throw new GitError({ code: "NOT_AUTHENTICATED", message: "no" });
    });
    (watch = h.make()).start();
    await vi.advanceTimersByTimeAsync(11_000);
    h.state.connection = 2;
    watch.connectionChanged();
    refuse();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(watch.observations()).toHaveLength(1);
  });

  it("asks again after a turn whose lookup never got an answer", async () => {
    const h = harness([workspace("a", null)]);
    h.state.pushed.set("a", sha("a"));
    h.discover.mockRejectedValueOnce(new GitError({ code: "NETWORK_ERROR", message: "offline" }));
    (watch = h.make()).start();
    watch.turnEnded("a");
    await minutes(10);
    expect(h.discover).toHaveBeenCalledTimes(2);
  });

  it("tries less and less often while GitHub can't be reached, then goes on as before", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", null)]);
    h.state.failure = new GitError({ code: "NETWORK_ERROR", message: "offline" });
    (watch = h.make()).start();
    await minutes(60);
    expect(h.read.mock.calls.length).toBeLessThanOrEqual(9);
    h.state.failure = null;
    await minutes(8);
    h.read.mockClear();
    await minutes(10);
    expect(h.read).toHaveBeenCalledTimes(5);
  });

  it("leaves only the repository it may not read alone", async () => {
    const h = harness([workspace("a", 1, "closed/off"), workspace("b", 2)]);
    h.answer(2, [check("test", null)]);
    h.read.mockImplementation(async ({ owner, numbers }) => {
      if (owner === "closed") throw new GitError({ code: "GITHUB_REPO_NOT_INSTALLED", message: "no" });
      return new Map(numbers.map((number) => [number, reading(number, [check("test", null)])]));
    });
    (watch = h.make()).start();
    await minutes(10);
    expect(h.read.mock.calls.filter(([request]) => request.owner === "closed")).toHaveLength(1);
    expect(h.read.mock.calls.filter(([request]) => request.owner === "o").length).toBeGreaterThan(3);
  });
});

describe("one notice for a failed check that blocks merging", () => {
  const failing = async (h: ReturnType<typeof harness>, checks: PrCheck[], extra: Partial<Reading["pr"]> = {}, rest = {}) => {
    h.answer(1, [check("test", null), check("lint", null)]);
    (watch = h.make()).start();
    await minutes(1);
    h.answer(1, checks, extra, rest);
    await minutes(2);
  };

  it("is given once for a commit; later failures and a re-run that fails again stay quiet", async () => {
    const h = harness([workspace("a", 1)]);
    await failing(h, [check("test", "failure"), check("lint", null)]);
    expect(h.notices).toEqual([{ commit: `o/r#1@${sha("a")}`, prNumber: 1, workspaceIds: ["a"], checks: ["test"] }]);
    h.answer(1, [check("test", "failure"), check("lint", "failure")]);
    await minutes(2);
    // Someone pressed Re-run in the window, which then reads the pull request itself.
    const again = [check("test", null), check("lint", "failure")];
    h.answer(1, again);
    watch!.observeWindowRead({ owner: "o", repo: "r", readAt: Date.now(), ...reading(1, again) } as never);
    await minutes(4);
    expect(watch!.observations()[0]!.checks).toMatchObject({ pending: 1 });
    h.answer(1, [check("test", "failure"), check("lint", "failure")]);
    await minutes(4);
    expect(watch!.observations()[0]!.checks).toMatchObject({ failed: 2 });
    expect(h.notices).toHaveLength(1);
  });

  it("is given again for a new commit", async () => {
    const h = harness([workspace("a", 1)]);
    await failing(h, [check("test", "failure"), check("lint", null)]);
    h.answer(1, [check("test", "failure"), check("lint", null)], { headSha: sha("b") });
    await minutes(2);
    expect(h.notices.map((notice) => notice.commit)).toEqual([`o/r#1@${sha("a")}`, `o/r#1@${sha("b")}`]);
  });

  it("names every check that failed in the same look", async () => {
    const h = harness([workspace("a", 1)]);
    await failing(h, [check("test", "failure"), check("lint", "timed_out")]);
    expect(h.notices.map((notice) => notice.checks)).toEqual([["test", "lint"]]);
  });

  it("is one notice for two workspaces with the same pull request", async () => {
    const h = harness([workspace("a", 1), workspace("b", 1)]);
    await failing(h, [check("test", "failure")]);
    expect(h.notices.map((notice) => notice.workspaceIds)).toEqual([["a", "b"]]);
  });

  it("isn't given for a failure older than the start of the app, nor again after a restart", async () => {
    const h = harness([workspace("a", 1), workspace("b", 2)]);
    h.answer(1, [check("test", "failure"), check("lint", null)], {}, { failedAt: new Map([["test", START - 1_000]]) });
    h.answer(2, [check("test", null)]);
    (watch = h.make()).start();
    await minutes(1);
    expect(h.notices).toEqual([]);
    h.answer(2, [check("test", "failure"), check("lint", null)]);
    await minutes(2);
    expect(h.notices).toHaveLength(1);
    watch.stop();
    // Its check failed anew by GitHub's clock (someone ran it again), on the commit already told.
    (watch = h.make()).start();
    await minutes(3);
    expect(h.notices).toHaveLength(1);
  });

  it("treats a failure without a time as old at the first look and as new later", async () => {
    const h = harness([workspace("a", 1), workspace("b", 2)]);
    h.answer(1, [check("test", "failure"), check("lint", null)], {}, { failedAt: new Map() });
    h.answer(2, [check("test", null)]);
    (watch = h.make()).start();
    await minutes(1);
    h.answer(2, [check("test", "failure")], {}, { failedAt: new Map() });
    await minutes(2);
    expect(h.notices.map((notice) => notice.prNumber)).toEqual([2]);
  });

  it("follows the branch's rule: an optional check is quiet, a required one isn't", async () => {
    const h = harness([workspace("a", 1)]);
    h.state.names = new Set(["lint"]);
    await failing(h, [check("test", "failure"), check("lint", null)]);
    expect(h.notices).toEqual([]);
    h.answer(1, [check("test", "failure"), check("lint", "failure", { required: true })]);
    await minutes(2);
    expect(h.notices.map((notice) => notice.checks)).toEqual([["lint"]]);
  });

  it.each([["there is no such rule", new Set<string>()], ["GitHub won't say", null]])("counts every failed check when %s", async (_case, names) => {
    const h = harness([workspace("a", 1)]);
    h.state.names = names;
    await failing(h, [check("test", "failure"), check("lint", null)]);
    expect(h.notices.map((notice) => notice.checks)).toEqual([["test"]]);
  });

  it.each(["cancelled", "stale", "action_required", "skipped", "neutral"])("doesn't count a check that ended %s", async (conclusion) => {
    const h = harness([workspace("a", 1)]);
    await failing(h, [check("test", conclusion)]);
    expect(h.notices).toEqual([]);
  });

  it("comes from the window's own read as well, so a failure seen on screen is settled there", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", null)]);
    (watch = h.make()).start();
    await minutes(1);
    watch.observeWindowRead({ owner: "o", repo: "r", readAt: Date.now(), ...reading(1, [check("test", "failure")]) } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.notices).toHaveLength(1);
    h.answer(1, [check("test", "failure")]);
    await minutes(10);
    expect(h.notices).toHaveLength(1);
  });
});

describe("one truth about a pull request", () => {
  it("drops an answer that began before the one it has", async () => {
    const h = harness([workspace("a", 1)]);
    let release!: () => void;
    h.read.mockImplementationOnce(async () => {
      const old = reading(1, [check("test", "failure")]);
      await new Promise<void>((resolve) => { release = resolve; });
      return new Map([[1, old]]);
    });
    (watch = h.make()).start();
    await vi.advanceTimersByTimeAsync(11_000);
    watch.observeWindowRead({ owner: "o", repo: "r", readAt: Date.now(), ...reading(1, [check("test", "success")]) } as never);
    release();
    await minutes(1);
    expect(watch.observations()).toMatchObject([{ workspaceId: "a", checks: { failed: 0, passed: 1 } }]);
    expect(h.notices).toEqual([]);
  });

  it("tells the window when a check fails and when it passes, and not when nothing changed", async () => {
    const h = harness([workspace("a", 1), workspace("b", 1)]);
    h.answer(1, [check("test", null)]);
    (watch = h.make()).start();
    await minutes(5);
    expect(h.changed).toEqual([["a", "b"]]);
    h.answer(1, [check("test", "failure"), check("lint", null)]);
    await minutes(2);
    h.answer(1, [check("test", "success"), check("lint", "success")]);
    await minutes(2);
    expect(h.changed).toHaveLength(3);
    expect(watch.observations().map((row) => [row.workspaceId, row.prNumber, row.checks?.passed])).toEqual([["a", 1, 2], ["b", 1, 2]]);
  });

  it("says it once for everything one request brought, and nothing for the same checks in another order", async () => {
    const h = harness([workspace("a", 1), workspace("b", 2)]);
    h.answer(1, [check("test", null), check("lint", "success")]);
    h.answer(2, [check("test", null)]);
    (watch = h.make()).start();
    await minutes(1);
    expect(h.changed).toEqual([["a", "b"]]);
    watch.observeWindowRead({ owner: "o", repo: "r", readAt: Date.now(), ...reading(1, [check("lint", "success", { required: undefined }), check("test", null)]) } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.changed).toHaveLength(1);
    expect(watch.observations().map((row) => row.source)).toEqual(["window", "engine"]);
  });

  it("keeps what only its own read knows when the window's read of the same commit lacks it", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", null)], { reviewDecision: "approved", mergeQueue: { position: 2 } });
    (watch = h.make()).start();
    await minutes(1);
    const { reviewDecision: _r, ...pr } = reading(1, []).pr;
    watch.observeWindowRead({ ...reading(1, [check("test", "success")]), owner: "o", repo: "r", readAt: Date.now(), pr } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(watch.observations()[0]!.pr).toMatchObject({ reviewDecision: "approved", mergeQueue: { position: 2 } });
  });

  it("records that a pull request was merged, and then leaves it alone", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", null)]);
    (watch = h.make()).start();
    await minutes(1);
    h.answer(1, [], { state: "merged" });
    await minutes(2);
    expect(h.record).toHaveBeenLastCalledWith(expect.objectContaining({ id: "a" }), expect.objectContaining({ state: "merged" }));
    h.read.mockClear();
    await minutes(30);
    expect(h.read).not.toHaveBeenCalled();
    expect(h.notices).toEqual([]);
  });

  it("forgets a workspace that is archived or removed", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", null)]);
    (watch = h.make()).start();
    await minutes(1);
    h.state.workspaces = [];
    expect(watch.observations()).toEqual([]);
    h.read.mockClear();
    await minutes(10);
    expect(h.read).not.toHaveBeenCalled();
  });

  it("does nothing with an answer that arrives after it was stopped", async () => {
    const h = harness([workspace("a", 1)]);
    let release!: () => void;
    h.read.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return new Map([[1, reading(1, [check("test", "failure")])]]);
    });
    (watch = h.make()).start();
    await vi.advanceTimersByTimeAsync(11_000);
    watch.stop();
    release();
    await minutes(5);
    expect(h.notices).toEqual([]);
    expect(h.changed).toEqual([]);
    expect(h.read).toHaveBeenCalledTimes(1);
  });
});
