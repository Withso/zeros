import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitError } from "../errors";
import type { PrCheck, PullRequestRead } from "../github";
import { prCheckCounts } from "../pr-check-counts";
import type { PullRequestAnswer, PullRequestHead, PullRequestReading } from "../pull-request-batch";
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
  const started = performance.now();
  const state = {
    workspaces, connection: 1 as number | null, answers: new Map<string, () => Reading>(), failure: null as Error | null,
    requestsPerRead: 1, pushed: new Map<string, string>(), names: new Set<string>() as ReadonlySet<string> | null, told: new Map<string, string>(),
    limits: {} as ReturnType<ConstructorParameters<typeof PullRequestWatch>[0]["limits"]>,
    githubNow: () => START + performance.now() - started,
  };
  const read = vi.fn(async ({ owner, repo, numbers }: { owner: string; repo: string; numbers: readonly number[] }) => {
    if (state.failure) throw state.failure;
    return new Map(numbers.flatMap((number) => {
      const answer = state.answers.get(`${owner}/${repo}#${number}`);
      return answer ? [[number, answer()] as [number, Reading]] : [];
    }));
  });
  const readHead = vi.fn(async ({ owner, repo, number }: { owner: string; repo: string; number: number }): Promise<PullRequestHead | null> => {
    const pr = state.answers.get(`${owner}/${repo}#${number}`)?.().pr;
    return pr ? { headSha: pr.headSha!, state: pr.state, othersFork: false } : null;
  });
  const readLimits = vi.fn(async () => {});
  const discover = vi.fn(async (_id: string, _head: string) => {});
  const requiredNames = vi.fn(async () => state.names);
  const notices: FailedChecksNotice[] = [], changed: string[][] = [], log: string[] = [];
  const record = vi.fn((row: WatchedWorkspace, pr: Reading["pr"]) => {
    const differs = row.prState !== pr.state; row.prState = pr.state; return differs;
  });
  const dependencies: ConstructorParameters<typeof PullRequestWatch>[0] = {
    workspaces: () => state.workspaces, connection: () => state.connection, readLimits, readHead, requiredNames, discover,
    read: async function* (request): AsyncGenerator<PullRequestAnswer> {
      const began = performance.now();
      let answers: Map<number, Reading>;
      try { answers = await read(request); } catch (error) { yield { numbers: request.numbers, error }; return; }
      for (const number of request.numbers) yield { number, began, reading: answers.get(number) ?? null };
    },
    pushedHead: async (row) => state.pushed.get(row.id) ?? null,
    record, rowsChanged: vi.fn(),
    toldCommit: (id) => state.told.get(id) ?? null, tellCommit: (id, commit) => { state.told.set(id, commit); },
    count: async (counter, run) => { const before = read.mock.calls.length; try { return await run(); } finally { counter.requests += (read.mock.calls.length - before) * state.requestsPerRead; } },
    limits: () => state.limits, githubNow: () => state.githubNow(),
    notify: (notice) => { notices.push(notice); }, changed: (ids) => { changed.push(ids); }, log: (line) => { log.push(line); },
  };
  const make = () => new PullRequestWatch(dependencies);
  const answer = (number: number, checks: PrCheck[], extra: Partial<Reading["pr"]> = {}, rest: Partial<Omit<Reading, "pr" | "checks">> = {}, repo = "o/r") =>
    state.answers.set(`${repo}#${number}`, () => reading(number, checks, extra, rest, repo));
  return { state, read, readHead, readLimits, discover, requiredNames, notices, changed, record, log, dependencies, make, answer };
}
const longAgo = { failedAt: new Map([["test", START - 60 * MINUTE]]) };
const windowRead = (checks: PrCheck[], extra: Partial<Reading["pr"]> = {}, row: Partial<PullRequestRead["row"]> = {}): PullRequestRead => ({
  owner: "o", repo: "r", began: performance.now(), row: { workspaceId: "a", prState: "ready", ...row }, ...reading(1, checks, extra) } as PullRequestRead);
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * MINUTE);

let watch: PullRequestWatch | undefined;
beforeEach(() => { vi.useFakeTimers({ now: START }); });
afterEach(() => { watch?.stop(); watch = undefined; vi.useRealTimers(); });

describe("when GitHub is asked", () => {
  it("refreshes settled rows together by PR address, including manual statuses, and skips recent window reads", async () => {
    const h = harness([{ ...workspace("a", 1), status: "cancelled" }, workspace("b", 2), workspace("c", 3), workspace("d", 4, "fork/r")]);
    const passed = [check("test", "success")];
    for (const number of [1, 2, 3]) h.answer(number, passed, {}, longAgo);
    h.answer(4, passed, {}, longAgo, "fork/r");
    (watch = h.make()).start();
    await minutes(5);
    expect(h.read).toHaveBeenCalledTimes(2);
    h.answer(2, [], { state: "merged" });
    h.answer(3, [], { state: "closed" });
    h.answer(4, passed, { state: "draft" }, {}, "fork/r");
    watch.observeWindowRead(windowRead(passed));
    await minutes(0.1);
    watch.refreshRows();
    watch.refreshRows();
    await minutes(0.1);
    expect(h.read.mock.calls.slice(2).map(([request]) => request)).toEqual([
      { owner: "o", repo: "r", numbers: [2, 3] }, { owner: "fork", repo: "r", numbers: [4] },
    ]);
    expect(h.state.workspaces.map(row => row.prState)).toEqual(["ready", "merged", "closed", "draft"]);
    h.answer(1, passed, { mergeableState: "dirty", isMergeable: false });
    await minutes(5);
    watch.refreshRows();
    await minutes(0.1);
    expect(watch.observations().find(row => row.workspaceId === "a")?.pr.mergeableState).toBe("dirty");
  });

  it("remembers a return after one minute until the last look is 90 seconds old", async () => {
    const h = harness([workspace("a", 1), workspace("b", 2)]);
    const passed = [check("test", "success")];
    for (const number of [1, 2]) h.answer(number, passed, {}, longAgo);
    (watch = h.make()).start();
    await vi.advanceTimersByTimeAsync(10_000);
    h.answer(2, [], { state: "merged" });
    await minutes(1);
    watch.refreshRows();
    watch.refreshRows();
    await vi.advanceTimersByTimeAsync(1_000);
    // The window refreshed the first row after the return.
    watch.observeWindowRead(windowRead(passed));
    await vi.advanceTimersByTimeAsync(28_999);
    expect(h.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.read.mock.calls.map(([request]) => request.numbers)).toEqual([[1, 2], [2]]);
    expect(h.state.workspaces[1]!.prState).toBe("merged");
    await minutes(5);
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it("batches twenty settled rows in two repositories over an hour without repeating announcements", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => workspace(String(i), i + 1, i < 10 ? "o/a" : "o/b"));
    const h = harness(rows);
    rows.forEach((_, i) => h.answer(i + 1, [check("test", "success")], {}, longAgo, i < 10 ? "o/a" : "o/b"));
    (watch = h.make()).start();
    await minutes(5);
    for (let tick = 1; tick < 12; tick++) {
      watch.refreshRows();
      await minutes(5);
    }
    expect(h.read).toHaveBeenCalledTimes(24);
    expect(h.readLimits).toHaveBeenCalledTimes(12);
    expect(h.changed).toHaveLength(2);
    expect(h.record).not.toHaveBeenCalled();
  });

  it("looks once at every open pull request, then every two minutes only where checks still run", async () => {
    const h = harness([workspace("a", 1), workspace("b", 2), workspace("c", 3)]);
    h.answer(1, [check("test", null)]);
    h.answer(2, [check("test", "success")], {}, longAgo);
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
    // One more, a few minutes later: another check can start only now.
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it("goes on when a check starts after nothing ran for a moment", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("lint", null)]);
    (watch = h.make()).start();
    await minutes(1);
    h.answer(1, [check("lint", "success")]);
    await minutes(2);
    h.answer(1, [check("lint", "success"), check("test", null)]);
    await minutes(20);
    h.answer(1, [check("lint", "success"), check("test", "failure")]);
    await minutes(2);
    expect(h.notices.map((notice) => notice.checks)).toEqual([["test"]]);
  });

  it("finds a check that starts a moment after the app did, on a commit whose others just ended", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("lint", "success")], {}, { failedAt: new Map([["lint", START - 5_000]]) });
    (watch = h.make()).start();
    await minutes(1);
    h.answer(1, [check("lint", "success"), check("test", null)]);
    await minutes(5);
    expect(watch.observations()[0]!.checks).toMatchObject({ pending: 1 });
  });

  it("goes on after the computer's clock was corrected", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", null)]);
    (watch = h.make()).start();
    await minutes(3);
    h.read.mockClear();
    vi.setSystemTime(Date.now() - 60 * MINUTE);
    h.answer(1, [check("test", "failure"), check("lint", null)], {}, { failedAt: new Map([["test", START + 4 * MINUTE]]) });
    await minutes(10);
    expect(h.read).toHaveBeenCalledTimes(5);
    expect(h.notices).toHaveLength(1);
    expect(watch.observations()[0]!.readAt).toBeLessThanOrEqual(Date.now());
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
      watch.observeWindowRead(windowRead([check("test", null)]));
      await minutes(1);
    }
    expect(h.read).not.toHaveBeenCalled();
    await minutes(3);
    expect(h.read).toHaveBeenCalled();
  });

  it("looks again after a turn that pushed a new commit, and not after one that didn't", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", "success")], {}, longAgo);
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

  it.each([[0.5, 15], [0.35, 8]])("with %f of the limit left, looks %i times in half an hour", async (share, looks) => {
    const h = running(1);
    h.state.limits = left(share);
    (watch = h.make()).start();
    await minutes(30);
    expect(h.read).toHaveBeenCalledTimes(looks);
  });

  it("doesn't look a pull request up with REST requests that are the person's, and reads the others", async () => {
    const h = harness([workspace("a", null), workspace("b", 2)]);
    h.answer(2, [check("test", null)]);
    h.state.pushed.set("a", sha("a"));
    h.state.limits = { ...left(0.8), core: { limit: 5_000, remaining: 1_000, resetAt: START + 50 * MINUTE } };
    (watch = h.make()).start();
    watch.turnEnded("a");
    await minutes(10);
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.read.mock.calls.length).toBeGreaterThan(2);
    h.state.limits = left(0.8);
    await minutes(4);
    expect(h.discover).toHaveBeenCalledTimes(1);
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

  it("leaves a pull request it may not read alone, and the repository only after the second", async () => {
    const h = harness([1, 2, 3, 4, 5].map((number) => workspace(`w${number}`, number)));
    const no = new GitError({ code: "GITHUB_REPO_NOT_INSTALLED", message: "no" });
    const asked: number[] = [];
    let refused = [2];
    const make = () => new PullRequestWatch({ ...h.dependencies, read: async function* ({ numbers }) {
      for (const number of numbers) {
        asked.push(number);
        yield refused.includes(number) ? { numbers: [number], error: no } : { number, began: performance.now(), reading: reading(number, [check("test", null)]) };
      }
    } });
    (watch = make()).start();
    await minutes(3);
    expect(asked).toEqual([1, 2, 3, 4, 5, 1, 3, 4, 5]);
    watch.stop();
    asked.length = 0;
    refused = [2, 3];
    (watch = make()).start();
    await minutes(10);
    expect(asked).toEqual([1, 2, 3]);
  });

  it("asks again for a lookup GitHub couldn't answer, and reads the others meanwhile", async () => {
    const h = harness([workspace("a", null), workspace("b", 2)]);
    h.answer(2, [check("test", null)]);
    h.state.pushed.set("a", sha("a"));
    h.discover.mockRejectedValue(new GitError({ code: "GITHUB_API_ERROR", message: "502" }));
    (watch = h.make()).start();
    watch.turnEnded("a");
    await minutes(30);
    expect(h.read.mock.calls.length).toBeGreaterThan(10);
    expect(h.discover.mock.calls.length).toBeGreaterThan(2);
    expect(h.discover.mock.calls.length).toBeLessThan(6);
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
    watch!.observeWindowRead(windowRead(again));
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

  it("isn't kept back by a check that failed before the start", async () => {
    const h = harness([workspace("a", 1)]);
    const old = { failedAt: new Map([["lint", START - 1_000], ["test", START + 3 * MINUTE]]) };
    h.answer(1, [check("lint", "failure"), check("test", null)], {}, old);
    (watch = h.make()).start();
    await minutes(3);
    expect(h.notices).toEqual([]);
    h.answer(1, [check("lint", "failure"), check("test", "failure")], {}, old);
    await minutes(2);
    expect(h.notices.map((notice) => notice.checks)).toEqual([["test"]]);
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
    watch.observeWindowRead(windowRead([check("test", "failure")]));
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
    watch.observeWindowRead(windowRead([check("test", "success")]));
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
    watch.observeWindowRead(windowRead([check("lint", "success", { required: undefined }), check("test", null)]));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.changed).toHaveLength(1);
    expect(watch.observations().map((row) => row.source)).toEqual(["window", "engine"]);
  });

  it.each(["reader", "window"])("doesn't put a row back that changed while the %s's answer was on its way", async (source) => {
    const h = harness([workspace("a", 1)]);
    const row = h.state.workspaces[0]!;
    row.prState = "draft";
    let release = () => {};
    if (source === "reader") h.read.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return new Map([[1, reading(1, [check("test", null)], { state: "draft" })]]);
    });
    h.answer(1, [check("test", null)]);
    (watch = h.make()).start();
    if (source === "reader") await vi.advanceTimersByTimeAsync(11_000);
    // The person marks it ready.
    row.prState = "ready";
    release();
    if (source === "window") watch.observeWindowRead(windowRead([check("test", null)], { state: "draft" }, { prState: "draft" }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(row.prState).toBe("ready");
    expect(h.record).not.toHaveBeenCalled();
    await minutes(3);
    expect(watch.observations()).toMatchObject([{ pr: { state: "ready" } }]);
  });

  it("keeps what only its own read knows when the window's read of the same commit lacks it", async () => {
    const h = harness([workspace("a", 1)]);
    h.answer(1, [check("test", null)], { reviewDecision: "approved", mergeQueue: { position: 2 } });
    (watch = h.make()).start();
    await minutes(1);
    const { reviewDecision: _r, ...pr } = reading(1, []).pr;
    watch.observeWindowRead({ ...windowRead([check("test", "success")]), pr });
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
