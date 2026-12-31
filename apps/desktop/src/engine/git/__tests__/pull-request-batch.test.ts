import type { Octokit } from "@octokit/rest";
import { describe, expect, it, vi } from "vitest";
import { GitError } from "../errors";
import { createPullRequestBatchReader, createPullRequestHeadReader, type PullRequestAnswer, type PullRequestReading } from "../pull-request-batch";

const head = "a".repeat(40);
const run = (name: string, conclusion: string | null, extra: Record<string, unknown> = {}) => ({
  __typename: "CheckRun", databaseId: 5, name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion,
  title: null, detailsUrl: `https://github.com/o/r/actions/runs/1/job/${name.length}`,
  startedAt: "2026-01-01T00:00:00Z", completedAt: conclusion ? "2026-01-01T00:01:00Z" : null,
  isRequired: false, checkSuite: { app: { slug: "github-actions" } }, ...extra,
});
const status = (context: string, state: string, extra: Record<string, unknown> = {}) => ({
  __typename: "StatusContext", context, state, targetUrl: "https://ci.test/1", description: null,
  createdAt: "2026-01-01T00:02:00Z", isRequired: false, ...extra,
});
const pull = (number: number, nodes: unknown[] | null, extra: Record<string, unknown> = {}) => ({
  number, url: `https://github.com/o/r/pull/${number}`, title: `PR ${number}`, state: "OPEN", isDraft: false, mergedAt: null,
  mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", headRefOid: head, baseRefName: "main",
  reviewDecision: null, mergeQueueEntry: null, autoMergeRequest: null, viewerCanEnableAutoMerge: false, viewerCanDisableAutoMerge: false,
  baseRef: { branchProtectionRule: null, rules: { nodes: [] } },
  commits: { nodes: [{ commit: { oid: head, statusCheckRollup: nodes && {
    contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
  } } }] },
  ...extra,
});
/** A GraphQL reply that answered some fields and refused others, as Octokit throws it. */
const partly = (data: unknown, errors: Array<{ type: string; path: Array<string | number>; message?: string }>) =>
  Object.assign(new Error("Request failed due to following response errors:\n - refused"), {
    name: "GraphqlResponseError", data, errors: errors.map((error) => ({ message: "Resource not accessible by personal access token", ...error })),
  });

function reader(graphql: ReturnType<typeof vi.fn>, jobs = vi.fn(async () => ({
  checks: { checks: [{ name: "test", status: "completed", conclusion: "failure", detailsUrl: null, startedAt: null, completedAt: 9 }],
    deployments: [], total: 1, passed: 0, failed: 1, pending: 0, partial: { refused: [], unseen: [] } },
  failedAt: new Map([["test", 9]]),
}))) {
  const oct = { graphql } as unknown as Octokit;
  const answers = createPullRequestBatchReader({ withAuth: (call) => call(oct), checksWithoutRollup: jobs });
  /** Every reading by its number; throws what GitHub couldn't answer. */
  const read = async (request: Parameters<typeof answers>[0]) => {
    const readings = new Map<number, PullRequestReading>();
    for await (const answer of answers(request)) {
      if ("numbers" in answer) throw answer.error;
      if (answer.reading) readings.set(answer.number, answer.reading);
    }
    return readings;
  };
  return { jobs, answers, read };
}

describe("reading a repository's pull requests in one request", () => {
  it("asks for all of them at once and maps each to the shape the pull request views use", async () => {
    const graphql = vi.fn(async (_query: string, _variables: unknown) => ({ repository: {
      p7: pull(7, [run("test", "FAILURE", { isRequired: true }), run("lint", "SUCCESS"), run("slow", null)]),
      p8: pull(8, null, { isDraft: true }),
      p9: pull(9, [run("test", "SUCCESS")], { state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" }),
    } }));
    const readings = await reader(graphql).read({ owner: "o", repo: "r", numbers: [7, 8, 9] });
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(graphql.mock.calls[0]![1]).toEqual({ owner: "o", name: "r" });
    expect(readings.get(7)).toMatchObject({
      pr: { number: 7, state: "ready", headSha: head, baseBranch: "main", mergeableState: "blocked", isMergeable: true },
      checks: { total: 3, passed: 1, failed: 1, pending: 1, checks: [
        { name: "test", status: "completed", conclusion: "failure", required: true, checkRunId: 5, rerunnable: true,
          completedAt: Date.parse("2026-01-01T00:01:00Z") },
        { name: "lint", conclusion: "success", required: false },
        { name: "slow", status: "in_progress", conclusion: null },
      ] },
    });
    expect(readings.get(8)).toMatchObject({ pr: { state: "draft" }, checks: { total: 0, checks: [] } });
    expect(readings.get(9)).toMatchObject({ pr: { state: "merged", mergedAt: Date.parse("2026-01-02T00:00:00Z") } });
  });

  it("never puts more than twenty pull requests into one request", async () => {
    const graphql = vi.fn(async (query: string) => ({ repository: Object.fromEntries(
      [...query.matchAll(/p(\d+): pullRequest\(number:\1\)/g)].map((match) => [`p${match[1]}`, pull(Number(match[1]), null)]),
    ) }));
    const numbers = Array.from({ length: 41 }, (_, index) => index + 1);
    const readings = await reader(graphql).read({ owner: "o", repo: "r", numbers });
    expect(graphql).toHaveBeenCalledTimes(3);
    expect(readings.size).toBe(41);
  });

  it("lists required checks that haven't reported and times a failed commit status by when it was set", async () => {
    const graphql = vi.fn(async () => ({ repository: { p7: pull(7, [status("ci/build", "FAILURE"), status("ci/other", "PENDING"), status("vercel – preview", "FAILURE")], {
      baseRef: { branchProtectionRule: { requiredStatusCheckContexts: ["ci/build"] },
        rules: { nodes: [{ type: "REQUIRED_STATUS_CHECKS", parameters: { requiredStatusChecks: [{ context: "e2e" }] } }] } },
    }) } }));
    const reading = (await reader(graphql).read({ owner: "o", repo: "r", numbers: [7] })).get(7)!;
    expect(reading.requiredNames).toEqual(["ci/build", "e2e"]);
    expect(reading.checks!.expected).toEqual([{ name: "e2e" }]);
    // A preview deployment that isn't required is no check, as in the window's own list.
    expect(reading.checks!.checks.map((check) => check.name)).toEqual(["ci/build", "ci/other"]);
    expect(reading.failedAt.get("ci/build")).toBe(Date.parse("2026-01-01T00:02:00Z"));
  });

  it("reads the remaining pages of a commit with more than a hundred checks", async () => {
    const graphql = vi.fn()
      .mockResolvedValueOnce({ repository: { p7: pull(7, null, { commits: { nodes: [{ commit: { oid: head, statusCheckRollup: {
        contexts: { pageInfo: { hasNextPage: true, endCursor: "next" }, nodes: [run("a", "SUCCESS")] } } } }] } }) } })
      .mockResolvedValueOnce({ repository: { p7: { headRefOid: head, commits: { nodes: [{ commit: { oid: head, statusCheckRollup: {
        contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [run("b", "FAILURE")] } } } }] } } } });
    const reading = (await reader(graphql).read({ owner: "o", repo: "r", numbers: [7] })).get(7)!;
    expect(graphql.mock.calls[1]![1]).toEqual({ owner: "o", name: "r", after: "next" });
    expect(reading.checks!.checks.map((check) => check.name)).toEqual(["a", "b"]);
  });

  it("reads the checks the longer way for a token that is refused them, and doesn't ask for them again", async () => {
    const refused = () => partly({ repository: { p7: pull(7, null, { commits: { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] } }) } },
      [{ type: "FORBIDDEN", path: ["repository", "p7", "commits", "nodes", 0, "commit", "statusCheckRollup"] }]);
    const graphql = vi.fn(async (query: string): Promise<unknown> => {
      if (query.includes("statusCheckRollup")) throw refused();
      return { repository: { p7: pull(7, null, { commits: undefined }) } };
    });
    const { read, jobs } = reader(graphql);
    const first = (await read({ owner: "o", repo: "r", numbers: [7] })).get(7)!;
    expect(first.checks).toMatchObject({ failed: 1, partial: { refused: [], unseen: [] } });
    expect(jobs).toHaveBeenCalledWith("o", "r", head, "main");
    await read({ owner: "o", repo: "r", numbers: [7] });
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(graphql.mock.calls[1]![0]).not.toContain("statusCheckRollup");
    expect(jobs).toHaveBeenCalledTimes(2);
  });

  it("leaves out a pull request that no longer exists and keeps the others", async () => {
    const graphql = vi.fn(async () => { throw partly({ repository: { p7: null, p8: pull(8, [run("test", "SUCCESS")]) } },
      [{ type: "NOT_FOUND", path: ["repository", "p7"] }]); });
    const readings = await reader(graphql).read({ owner: "o", repo: "r", numbers: [7, 8] });
    expect([...readings.keys()]).toEqual([8]);
  });

  it("does not read a refused merge queue or protection rule as an unreadable pull request", async () => {
    const graphql = vi.fn(async () => { throw partly({ repository: { p7: pull(7, [run("test", "FAILURE")], { baseRef: null }) } },
      [{ type: "FORBIDDEN", path: ["repository", "p7", "mergeQueueEntry"] }, { type: "FORBIDDEN", path: ["repository", "p7", "baseRef", "branchProtectionRule"] }]); });
    const reading = (await reader(graphql).read({ owner: "o", repo: "r", numbers: [7] })).get(7)!;
    expect(reading.checks!.failed).toBe(1);
    expect(reading.requiredNames).toBeUndefined();
  });

  it("says that a repository can't be read instead of answering with nothing", async () => {
    const graphql = vi.fn(async () => { throw partly({ repository: null }, [{ type: "NOT_FOUND", path: ["repository"] }]); });
    await expect(reader(graphql).read({ owner: "o", repo: "r", numbers: [7] })).rejects.toMatchObject({ code: "GITHUB_REPO_NOT_INSTALLED" });
  });

  const all = async (answers: AsyncIterable<PullRequestAnswer>) => {
    const rows: PullRequestAnswer[] = [];
    for await (const answer of answers) rows.push(answer);
    return { read: rows.flatMap((row) => "numbers" in row ? [] : [row.number]).sort((a, b) => a - b), failed: rows.flatMap((row) => "numbers" in row ? [row.numbers] : []) };
  };
  const broken = () => new GitError({ code: "GITHUB_API_ERROR", message: "502" });
  const numbersIn = (query: string) => [...query.matchAll(/p(\d+): pullRequest/g)].map((match) => Number(match[1]));
  const numbers = Array.from({ length: 20 }, (_, index) => index + 1);

  it("finds the one pull request that GitHub can't answer for", async () => {
    const graphql = vi.fn(async (query: string) => {
      if (numbersIn(query).includes(7)) throw broken();
      return { repository: Object.fromEntries(numbersIn(query).map((number) => [`p${number}`, pull(number, null)])) };
    });
    const { read, failed } = await all(reader(graphql).answers({ owner: "o", repo: "r", numbers }));
    expect(read).toEqual(numbers.filter((number) => number !== 7));
    expect(failed).toEqual([[7]]);
    expect(graphql.mock.calls.length).toBeLessThanOrEqual(11);
  });

  it("gives up after a few requests when GitHub can't answer for any, and at once when it refuses", async () => {
    const graphql = vi.fn(async () => { throw broken(); });
    const { read, failed } = await all(reader(graphql).answers({ owner: "o", repo: "r", numbers }));
    expect(read).toEqual([]);
    expect(failed.flat().sort((a, b) => a - b)).toEqual(numbers);
    expect(graphql.mock.calls.length).toBeLessThanOrEqual(13);
    const limited = vi.fn(async () => { throw new GitError({ code: "GITHUB_RATE_LIMITED", message: "no" }); });
    expect((await all(reader(limited).answers({ owner: "o", repo: "r", numbers }))).failed).toEqual([numbers]);
    expect(limited).toHaveBeenCalledTimes(1);
  });

  it("doesn't take checks GitHub failed to look up for no checks, nor a pull request for a gone one", async () => {
    const graphql = vi.fn(async () => { throw partly({ repository: { p7: null, p8: pull(8, null), p9: pull(9, [run("test", "SUCCESS")]) } },
      [{ type: "INTERNAL", path: ["repository", "p7"] }, { type: "INTERNAL", path: ["repository", "p8", "commits", "nodes", 0, "commit", "statusCheckRollup"] }]); });
    expect(await all(reader(graphql).answers({ owner: "o", repo: "r", numbers: [7, 8, 9] }))).toEqual({ read: [9], failed: [[7], [8]] });
  });

  it.each([["the repository's own branch", false, "o", false], ["the person's own copy", true, "ME", false], ["somebody else's copy", true, "someone", true], ["a copy that is gone", true, null, true]])(
    "says whose branch it is: %s", async (_case, isCrossRepository, owner, othersFork) => {
      const graphql = vi.fn(async () => ({ viewer: { login: "me" }, repository: { p7: { number: 7, state: "OPEN", isDraft: true, headRefOid: head,
        isCrossRepository, headRepositoryOwner: owner && { login: owner } } } }));
      const read = createPullRequestHeadReader({ withAuth: (call) => call({ graphql } as unknown as Octokit) });
      await expect(read({ owner: "o", repo: "r", number: 7 })).resolves.toEqual({ headSha: head, state: "draft", othersFork });
    });
});
