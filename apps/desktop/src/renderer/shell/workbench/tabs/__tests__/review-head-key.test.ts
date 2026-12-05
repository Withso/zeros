import { describe, expect, it } from "vitest";
import type { PR, PrChecksResult, PrCommitSummary } from "../../../../platform/git";
import type { ReviewProvider } from "../../../pr/review-provider";
import { peekReviewLiveData, prefetchReviewLiveData } from "../review-data";
import { reviewFilesShowable } from "../review-files-freshness";

// Regression (B14): after a push, Review showed the old 9 files / 2 commits for about 6 s. The PR row (with its new
// head) had arrived, so those numbers belonged to another revision: a different key, which shows as loading.
const A = "a".repeat(40), B = "b".repeat(40), C1 = "c".repeat(40);
const pr = (headSha: string) => ({ number: 42, url: "https://github.com/o/r/pull/42", state: "ready", title: "t", body: "",
  authorLogin: "o", baseBranch: "main", headBranch: "f", headSha, mergeableState: "clean", isMergeable: true,
  createdAt: 1, updatedAt: 2, mergedAt: null }) as PR;
const commit = (sha: string) => ({ sha, abbreviatedSha: sha.slice(0, 7), message: "m", authorName: "o", authorLogin: null,
  authorAvatarUrl: null, date: 1, coAuthors: [], additions: null, deletions: null, changedFiles: null }) satisfies PrCommitSummary;
const checks: PrChecksResult = { checks: [], deployments: [], total: 0, passed: 0, failed: 0, pending: 0 };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function source(cacheKey: string) {
  let head = A, commits: Promise<PrCommitSummary[]> = Promise.resolve([commit(C1), commit(A)]), prRead: Promise<PR> | null = null;
  const provider: ReviewProvider = { family: "github", hostOrigin: "github.com", cacheKey, hostLabel: "GitHub",
    capabilities: { reviewNoun: "pull request", mergeMethods: [] },
    authStatus: async () => ({ authenticated: true, login: "o" }),
    getPr: async () => prRead ?? pr(head), getChecks: async () => checks, getCommits: () => commits, getTimeline: async () => [],
    addComment: async () => ({ id: 1, url: "" }), merge: async () => ({ sha: "x" }), markReady: async () => pr(head) };
  return { provider, push(next: string, nextCommits: Promise<PrCommitSummary[]>, nextPr?: Promise<PR>) {
    head = next; commits = nextCommits; prRead = nextPr ?? null; } };
}

describe.each(["personal-workspace", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])(
  "Review commits after the PR head moves (%s)", workspace => {
  it("drops commits from the old head once the new head is known, until the new list arrives", async () => {
    const s = source(`b14-drop-${workspace}`);
    await prefetchReviewLiveData(s.provider, workspace, 42, { force: true });
    expect(peekReviewLiveData(s.provider, workspace, 42).commits).toHaveLength(2);
    const later = deferred<PrCommitSummary[]>();
    s.push(B, later.promise);
    const refresh = prefetchReviewLiveData(s.provider, workspace, 42, { force: true });
    await flush();
    expect(peekReviewLiveData(s.provider, workspace, 42).pr?.headSha).toBe(B);
    expect(peekReviewLiveData(s.provider, workspace, 42).commits).toBeNull();
    later.resolve([commit(C1), commit(A), commit(B)]);
    await refresh;
    expect(peekReviewLiveData(s.provider, workspace, 42).commits).toHaveLength(3);
  });

  it("keeps a new commit list that arrived before the new PR row", async () => {
    const s = source(`b14-keep-${workspace}`);
    await prefetchReviewLiveData(s.provider, workspace, 42, { force: true });
    const row = deferred<PR>();
    s.push(B, Promise.resolve([commit(C1), commit(A), commit(B)]), row.promise);
    const refresh = prefetchReviewLiveData(s.provider, workspace, 42, { force: true });
    await flush();
    row.resolve(pr(B));
    await refresh;
    expect(peekReviewLiveData(s.provider, workspace, 42).commits).toHaveLength(3);
  });

  it("retains the same head's commits while they revalidate", async () => {
    const s = source(`b14-same-${workspace}`);
    await prefetchReviewLiveData(s.provider, workspace, 42, { force: true });
    const later = deferred<PrCommitSummary[]>();
    s.push(A, later.promise);
    const refresh = prefetchReviewLiveData(s.provider, workspace, 42, { force: true });
    await flush();
    expect(peekReviewLiveData(s.provider, workspace, 42).commits).toHaveLength(2);
    later.resolve([commit(C1), commit(A)]);
    await refresh;
  });
});

describe("reviewFilesShowable", () => {
  it("does not paint a published diff read at another head than the PR's known head", () => {
    expect(reviewFilesShowable({ retained: { headSha: A }, publishedDiff: true, prHeadSha: B })).toBe(false);
  });
  it("paints the same head, an unknown head, and a local base diff while they revalidate", () => {
    expect(reviewFilesShowable({ retained: { headSha: A }, publishedDiff: true, prHeadSha: A })).toBe(true);
    expect(reviewFilesShowable({ retained: { headSha: A }, publishedDiff: true })).toBe(true);
    expect(reviewFilesShowable({ retained: {}, publishedDiff: true, prHeadSha: B })).toBe(true);
    expect(reviewFilesShowable({ retained: { headSha: A }, publishedDiff: false, prHeadSha: B })).toBe(true);
    expect(reviewFilesShowable({ retained: undefined, publishedDiff: true, prHeadSha: B })).toBe(false);
  });
});
