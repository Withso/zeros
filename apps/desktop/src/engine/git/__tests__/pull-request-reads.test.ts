import type { Octokit } from "@octokit/rest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ runFile: vi.fn() }));
vi.mock("../git-exec", async (original) => ({
  ...await original<typeof import("../git-exec")>(),
  runFile: mocks.runFile,
}));
vi.mock("../worktree", async (original) => ({
  ...await original<typeof import("../worktree")>(),
  getWorkspace: (id: string) => ({ id, repoRoot: `/fixtures/${id}`, branch: "topic", prNumber: 7 }),
}));
vi.mock("../../settings/repo-git", () => ({ resolveRepoGit: () => ({ remote: "origin" }) }));

import type { PullRequestReading } from "../pull-request-batch";
import { getPrChecks, readPullRequestBatch, setOctokitFactoryForTesting, setPullRequestReadObserver, setTokenStoreForTesting } from "../github";

const head = "a".repeat(40);
const job = { id: 5, name: "test", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/1/job/5",
  started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:01:00Z" };
function client() {
  return {
    pulls: { get: vi.fn(async () => ({ data: {
      number: 7, html_url: "https://github.com/fixture/repository/pull/7", state: "open", draft: false, title: "Title", body: "",
      user: null, base: { ref: "main" }, head: { ref: "topic", sha: head }, mergeable: true, mergeable_state: "blocked",
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", merged_at: null,
    } })) },
    graphql: vi.fn(async (_query: string): Promise<unknown> => ({})),
    checks: { listForRef: vi.fn(async () => ({ data: { check_runs: [
      { id: 5, name: "test", status: "completed", conclusion: "failure", details_url: null, started_at: null, completed_at: "2026-01-01T00:01:00Z", app: null },
    ] } })) },
    repos: {
      listCommitStatusesForRef: vi.fn(async () => ({ data: [{ context: "ci/build", state: "failure", target_url: null, created_at: "2026-01-01T00:03:00Z" }] })),
      getBranch: vi.fn(async () => ({ data: { protection: { required_status_checks: { contexts: ["test"], checks: [] } } } })),
    },
    request: vi.fn(async () => ({ data: [] })),
    actions: {
      listWorkflowRunsForRepo: vi.fn(async () => ({ data: { workflow_runs: [{ id: 11, run_attempt: 1, status: "completed" }] } })),
      listJobsForWorkflowRun: vi.fn(async () => ({ data: { jobs: [job] } })),
    },
  };
}
let oct: ReturnType<typeof client>;
beforeEach(() => {
  mocks.runFile.mockReset().mockResolvedValue({ stdout: "https://github.com/fixture/repository.git\n", stderr: "" });
  oct = client();
  setTokenStoreForTesting({ get: async () => "github_pat_fixture", set: async () => {}, clear: async () => {} });
  setOctokitFactoryForTesting(() => oct as unknown as Octokit);
});
afterEach(() => { setPullRequestReadObserver(null); setTokenStoreForTesting(null); setOctokitFactoryForTesting(null); vi.useRealTimers(); });

describe("the window's own read of a pull request's checks", () => {
  it("is also told to the engine's reader, with the moment it began", async () => {
    const seen = vi.fn();
    setPullRequestReadObserver(seen);
    const before = performance.now();
    const answer = await getPrChecks({ workspaceId: "ws", prNumber: 7 });
    expect(seen).toHaveBeenCalledTimes(1);
    const read = seen.mock.calls[0]![0];
    expect(read.began).toBeGreaterThanOrEqual(before);
    expect(read).toMatchObject({ owner: "fixture", repo: "repository", requiredNames: ["test"],
      pr: { number: 7, state: "ready", headSha: head, baseBranch: "main", mergeableState: "blocked" } });
    expect(read.checks).toEqual(answer);
    expect([...read.failedAt]).toEqual([["test", Date.parse("2026-01-01T00:01:00Z")], ["ci/build", Date.parse("2026-01-01T00:03:00Z")]]);
  });

  it("still answers the window when the reader throws", async () => {
    setPullRequestReadObserver(() => { throw new Error("reader"); });
    await expect(getPrChecks({ workspaceId: "ws", prNumber: 7 })).resolves.toMatchObject({ failed: 2 });
  });
});

describe("a batch with a fine-grained token", () => {
  const refuse = () => oct.graphql.mockImplementation(async (query: string) => {
    const data = { repository: { p7: { number: 7, url: "https://github.com/fixture/repository/pull/7", title: "Title", state: "OPEN", isDraft: false,
      mergedAt: null, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", headRefOid: head, baseRefName: "main", baseRef: null } } };
    if (!query.includes("statusCheckRollup")) return data;
    throw Object.assign(new Error("Resource not accessible by personal access token"), {
      data, errors: [{ type: "FORBIDDEN", path: ["repository", "p7", "commits", "nodes", 0, "commit", "statusCheckRollup"] }],
    });
  });

  it("reads Actions jobs and commit statuses, never the refused list, and the branch rule once", async () => {
    refuse();
    const read = async () => (await readPullRequestBatch({ owner: "fixture", repo: "repository", numbers: [7] }).next()).value as { reading: PullRequestReading };
    const { reading } = await read();
    expect(reading.checks).toMatchObject({ total: 2, failed: 2, partial: { refused: [], unseen: [] },
      checks: [{ name: "test", required: true }, { name: "ci/build", required: false }] });
    expect(reading.requiredNames).toEqual(["test"]);
    expect(oct.checks.listForRef).not.toHaveBeenCalled();
    expect(oct.pulls.get).not.toHaveBeenCalled();
    await read();
    expect(oct.repos.getBranch).toHaveBeenCalledTimes(1);
    expect(oct.actions.listJobsForWorkflowRun).toHaveBeenCalledTimes(1);
  });
});
