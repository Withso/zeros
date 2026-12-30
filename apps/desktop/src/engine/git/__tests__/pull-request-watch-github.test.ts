import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeZerosDb, openZerosDb } from "../../db";
import { engineGithubTokenStore, seedGithubCredential } from "../engine-token-store";
import { setOctokitFactoryForTesting, setTokenStore, setTokenStoreForTesting } from "../github";
import { forgetGithubRateLimits } from "../github-rate-limit";
import { PullRequestWatch } from "../pull-request-watch";
import { pullRequestWatchPorts } from "../pull-request-watch-ports";
import { insertWorkspace, setStateRootForTesting } from "../state";

// The reader with its real ports, database and GitHub client, against a GitHub of our own.

const START = Date.parse("2026-01-01T12:00:00Z"), MINUTE = 60_000, HOUR = 60 * MINUTE;
const sha = (number: number) => number.toString(16).padStart(40, "a");
interface Pull {
  number: number; repo: string; head: string; draft?: boolean; fork?: string;
  /** When its one check fails. */
  failsAt?: number;
}
interface Github {
  pulls: Pull[]; runsEach: number; left: { core: number; graphql: number }; lowest: { core: number; graphql: number };
  asked: { at: number; path: string; name?: string }[]; refused: number;
  /** GitHub's clock minus this computer's. */
  ahead: number;
  /** An answer in place of the usual one. */
  instead: (path: string, body: string) => Response | null | Promise<Response | null>;
}

let root: string, watch: PullRequestWatch | undefined, github: Github;
const told: { minute: number; number: number }[] = [];
const broken = () => new Response("{}", { status: 502 });
const time = () => Date.now() + github.ahead;
const failed = (pull: Pull) => pull.failsAt !== undefined && time() >= pull.failsAt;

function answer(token: boolean): typeof fetch {
  let resetAt = START + HOUR;
  return async (input, init) => {
    const url = new URL(String((input as Request).url ?? input)), at = url.pathname, body = String(init?.body ?? "");
    const kind = at === "/graphql" ? "graphql" : "core";
    if (time() >= resetAt) { github.left = { core: 5_000, graphql: 5_000 }; resetAt += HOUR; }
    const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: {
      "content-type": "application/json", date: new Date(time()).toUTCString(), "x-ratelimit-limit": "5000", "x-ratelimit-resource": kind,
      "x-ratelimit-remaining": String(github.left[kind]), "x-ratelimit-reset": String(resetAt / 1_000),
    } });
    const row = (left: number) => ({ limit: 5_000, remaining: left, reset: resetAt / 1_000, used: 5_000 - left });
    const instead = await github.instead(at + url.search, body);
    if (at === "/rate_limit") return instead ?? reply({ resources: { core: row(github.left.core), graphql: row(github.left.graphql) }, rate: row(github.left.core) });
    const { query = "", variables = {} } = body ? JSON.parse(body) as { query: string; variables: Record<string, string> } : {};
    github.asked.push({ at: Date.now(), path: at, name: variables.name });
    if (github.left[kind] <= 0) { github.refused += 1; return reply({ message: "API rate limit exceeded" }, 403); }
    github.left[kind] -= 1;
    github.lowest[kind] = Math.min(github.lowest[kind], github.left[kind]);
    if (instead) return instead;
    if (kind === "graphql") {
      const errors: unknown[] = [];
      const repository = Object.fromEntries([...query.matchAll(/p(\d+): pullRequest/g)].map(([, number]) => {
        const pull = github.pulls.find((candidate) => candidate.number === Number(number))!;
        const checks = query.includes("statusCheckRollup");
        if (checks && token) errors.push({ type: "FORBIDDEN", path: ["repository", `p${number}`, "commits", "nodes", 0, "commit", "statusCheckRollup"] });
        return [`p${number}`, {
          number: pull.number, url: `https://github.com/${pull.repo}/pull/${number}`, title: `PR ${number}`, state: "OPEN", isDraft: pull.draft === true,
          mergedAt: null, mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE", headRefOid: pull.head, baseRefName: "main", baseRef: null,
          isCrossRepository: pull.fork !== undefined, headRepositoryOwner: { login: pull.fork ?? "o" },
          ...(checks ? { commits: { nodes: [{ commit: { oid: pull.head, statusCheckRollup: token ? null : { contexts: { pageInfo: { hasNextPage: false }, nodes: [{
            __typename: "CheckRun", databaseId: 1, name: "test", status: failed(pull) ? "COMPLETED" : "IN_PROGRESS", conclusion: failed(pull) ? "FAILURE" : null,
            completedAt: failed(pull) ? new Date(pull.failsAt!).toISOString() : null, isRequired: false }] } } } }] } } : {}),
        }];
      }));
      return reply({ data: { viewer: { login: "me" }, repository }, ...(errors.length ? { errors } : {}) });
    }
    if (at.endsWith("/actions/runs")) {
      const pull = github.pulls.find((candidate) => candidate.head === url.searchParams.get("head_sha"));
      return reply({ workflow_runs: Array.from({ length: pull ? github.runsEach : 0 }, (_, run) => ({
        id: pull!.number * 1_000 + run, run_attempt: 1, status: failed(pull!) ? "completed" : "in_progress" })) });
    }
    const jobs = /\/actions\/runs\/(\d+)\/jobs$/.exec(at);
    if (jobs) {
      const pull = github.pulls.find((candidate) => candidate.number === Math.floor(Number(jobs[1]) / 1_000))!;
      return reply({ jobs: [{ id: Number(jobs[1]), name: "test", status: failed(pull) ? "completed" : "in_progress", conclusion: failed(pull) ? "failure" : null,
        html_url: "https://github.com/x", started_at: null, completed_at: failed(pull) ? new Date(pull.failsAt!).toISOString() : null }] });
    }
    return reply(at.includes("/branches/") && !at.includes("/rules/") ? { name: "main", protection: {} } : []);
  };
}

function setup({ count = 1, token = false, repo = () => "o/r", pull = () => ({}), left = {}, runsEach = 3 }: {
  count?: number; token?: boolean; repo?: (number: number) => string; pull?: (number: number) => Partial<Pull>; left?: Partial<Github["left"]>; runsEach?: number;
} = {}) {
  const numbers = Array.from({ length: count }, (_, at) => at + 1);
  const start = { core: 5_000, graphql: 5_000, ...left };
  github = { pulls: numbers.map((number) => ({ number, repo: repo(number), head: sha(number), ...pull(number) })), runsEach,
    left: { ...start }, lowest: { ...start }, asked: [], refused: 0, ahead: 0, instead: () => null };
  for (const { number, repo: name, draft } of github.pulls)
    insertWorkspace({ id: `ws_${number}`, repoSlug: "app", repoRoot: `/repo/${name}`, branch: `b${number}`, baseBranch: "main", baseSha: "", path: `/work/${number}`,
      agentId: null, status: "in-review", prNumber: number, prState: draft ? "draft" : "ready", prUrl: `https://github.com/${name}/pull/${number}`, prTitle: `PR ${number}`,
      stack: null, createdAt: 1, archivedAt: null, notes: null, placement: "local", organizationId: null } as never);
  vi.stubGlobal("fetch", vi.fn(answer(token)));
  signIn(token);
  watch = new PullRequestWatch(pullRequestWatchPorts({ changed: () => {}, rowsChanged: () => {}, log: () => {}, hasOrganization: () => true,
    notify: ({ prNumber }) => { told.push({ minute: (Date.now() - START) / MINUTE, number: prNumber }); } }));
  watch.start();
}
const signIn = (token: boolean) => seedGithubCredential({ method: "pat", accessToken: token ? "github_pat_x" : "ghp_x", gitHost: "github.com", gitHttpUsername: "x-access-token" });
const minutes = async (count: number) => { for (let at = 0; at < count * 4; at++) await vi.advanceTimersByTimeAsync(15_000); };

beforeAll(async () => { await import("@octokit/rest"); });
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-pr-github-")));
  setStateRootForTesting(root);
  openZerosDb();
  vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
  setOctokitFactoryForTesting(null);
  setTokenStore(engineGithubTokenStore);
  forgetGithubRateLimits();
  told.length = 0;
});
afterEach(() => {
  watch?.stop();
  seedGithubCredential(null, null);
  setTokenStoreForTesting(null);
  closeZerosDb();
  setStateRootForTesting(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("what GitHub can't answer", () => {
  it("ends with its own repository, which is asked less and less often", async () => {
    setup({ count: 2, repo: (number) => `o/r${number}`, pull: () => ({ failsAt: START + 3 * MINUTE }) });
    github.instead = (_path, body) => body.includes('"name":"r1"') ? broken() : null;
    await minutes(60);
    expect(told.map((notice) => notice.number)).toEqual([2]);
    expect(told[0]!.minute).toBeLessThan(6);
    const asked = github.asked.filter((request) => request.name === "r1").map((request) => request.at);
    const gaps = asked.slice(1).map((at, index) => at - asked[index]!);
    expect(gaps.length).toBeGreaterThan(2);
    expect(gaps.every((gap, index) => index === 0 || gap > gaps[index - 1]!)).toBe(true);
    github.instead = () => null;
    await minutes(60);
    expect(told.map((notice) => notice.number)).toEqual([2, 1]);
  });

  it("takes nothing of what was already read with it, and the rest is read too", async () => {
    setup({ count: 40, token: true, pull: (number) => number === 1 || number === 40 ? { failsAt: START + 5_000 } : {} });
    let once = true;
    github.instead = (at) => once && at.includes(`head_sha=${sha(35)}`) ? (once = false, broken()) : null;
    await minutes(1);
    expect(told.map((notice) => notice.number)).toEqual([1, 40]);
    expect(watch!.observations()).toHaveLength(39);
    await minutes(30);
    expect(watch!.observations()).toHaveLength(40);
  });

  it.each([["its checks", true, `head_sha=${sha(7)}`], ["the request it is in", false, "p7: pullRequest"]])(
    "doesn't silence its neighbours when %s fail every time", async (_case, token, part) => {
      setup({ count: 20, token, pull: (number) => number === 1 || number === 20 ? { failsAt: START + 5_000 } : {} });
      github.instead = (at, body) => (at + body).includes(part) ? broken() : null;
      await minutes(1);
      expect(told.map((notice) => notice.number).sort()).toEqual([1, 20]);
      expect(watch!.observations()).toHaveLength(19);
      const before = github.asked.length;
      await minutes(1);
      expect(github.asked.length - before).toBeLessThan(20);
    });
});

describe("what stays for the person", () => {
  it.each([
    ["REST requests of a token", { token: true, left: { core: 1_040 }, runsEach: 8 }, "core"],
    ["points of an account", { repo: (number: number) => `o/r${number}`, left: { graphql: 1_015 } }, "graphql"],
  ] as const)("is at least a thousand %s, also in the middle of a round", async (_case, options, kind) => {
    setup({ count: 20, ...options });
    await minutes(50);
    expect(github.lowest[kind]).toBeGreaterThanOrEqual(1_000);
    expect(github.lowest[kind]).toBeLessThan(1_010);
    expect(github.refused).toBe(0);
    const kept = watch!.observations().length;
    expect(kept).toBeGreaterThan(1);
    expect(kept).toBeLessThan(20);
    // GitHub counts anew.
    await minutes(20);
    expect(watch!.observations()).toHaveLength(20);
  });

  it("is asked about before the first request, and nothing is read without an answer", async () => {
    setup({ count: 5, left: { core: 1_000, graphql: 1_000 } });
    await minutes(50);
    expect(github.asked).toEqual([]);
    github.instead = (at) => at === "/rate_limit" ? broken() : null;
    await minutes(60);
    expect(github.asked).toEqual([]);
    github.instead = () => null;
    await minutes(10);
    expect(watch!.observations()).toHaveLength(5);
  });

  it.each([["one repository", () => "o/r"], ["a repository each", (number: number) => `o/r${number}`]])(
    "leaves a token with a hundred pull requests in %s under a thousand requests in any hour", async (_case, repo) => {
      setup({ count: 100, token: true, repo });
      await minutes(180);
      const at = github.asked.map((request) => request.at);
      const busiest = Math.max(...at.map((from) => at.filter((later) => later >= from && later < from + HOUR).length));
      expect(busiest).toBeLessThanOrEqual(1_000);
      expect(at.length).toBeGreaterThan(2_000);
      expect(watch!.observations()).toHaveLength(100);
    }, 60_000);
});

describe("a computer clock that is corrected while Zeros runs", () => {
  it("makes no old failure new, and stops nothing", async () => {
    vi.setSystemTime(START - 24 * HOUR);
    setup({ count: 2, pull: (number) => ({ failsAt: number === 1 ? START - 5 * HOUR : START + 20 * MINUTE }) });
    github.ahead = 24 * HOUR;
    await vi.advanceTimersByTimeAsync(5_000);
    vi.setSystemTime(START + 5_000);
    github.ahead = 0;
    await minutes(5);
    expect(told).toEqual([]);
    // Now an hour ahead, and back again.
    vi.setSystemTime(Date.now() + HOUR);
    github.ahead = -HOUR;
    await minutes(5);
    expect(told).toEqual([]);
    vi.setSystemTime(Date.now() - HOUR);
    github.ahead = 0;
    await minutes(15);
    expect(told.map((notice) => notice.number)).toEqual([2]);
  });
});

describe("right before the notice", () => {
  /** Holds the reader's own answer back until it is let go. */
  const hold = (part: string) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let once = true;
    const usual = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      const reply = await usual(input, init);
      if (once && String(init?.body ?? "").includes(part)) { once = false; await gate; }
      return reply;
    });
    return release;
  };

  it("looks whether the commit is still the newest", async () => {
    setup({ pull: () => ({ failsAt: START + 5_000 }) });
    const release = hold("statusCheckRollup");
    await vi.advanceTimersByTimeAsync(11_000);
    Object.assign(github.pulls[0]!, { head: sha(999), failsAt: undefined });
    release();
    await minutes(10);
    expect(told).toEqual([]);
    github.pulls[0]!.failsAt = Date.now();
    await minutes(3);
    expect(told).toHaveLength(1);
  });

  it("looks whether GitHub is still connected, and says it once it is again", async () => {
    setup({ pull: () => ({ failsAt: START + 5_000 }) });
    const release = hold("statusCheckRollup");
    await vi.advanceTimersByTimeAsync(11_000);
    seedGithubCredential(null, null);
    watch!.connectionChanged();
    release();
    await minutes(10);
    expect(told).toEqual([]);
    signIn(false);
    watch!.connectionChanged();
    await minutes(1);
    expect(told).toHaveLength(1);
  });

  it("stays quiet about someone else's fork, not about the person's own", async () => {
    setup({ count: 2, pull: (number) => ({ failsAt: START + 5_000, fork: number === 1 ? "someone" : "Me" }) });
    await minutes(20);
    expect(told.map((notice) => notice.number)).toEqual([2]);
    expect(watch!.observations().map((row) => row.checks?.failed)).toEqual([1, 1]);
  });

  it("waits with a draft until it is ready, also on GitHub, and still fails", async () => {
    setup({ count: 2, pull: () => ({ draft: true, failsAt: START - HOUR }) });
    await minutes(10);
    expect(told).toEqual([]);
    for (const pull of github.pulls) pull.draft = false;
    github.pulls[1]!.failsAt = undefined;
    await minutes(13);
    expect(told.map((notice) => notice.number)).toEqual([1]);
    await minutes(30);
    expect(told).toHaveLength(1);
  });
});
