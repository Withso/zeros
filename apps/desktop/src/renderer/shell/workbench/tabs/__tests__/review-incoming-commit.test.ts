// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PR, PrChecksResult, PrCommitSummary } from "../../../../platform/git";
import type { ReviewProvider } from "../../../pr/review-provider";
import { invalidateWorkspacePrRefs } from "../../../pr/pr-ref-version";
import { peekReviewLiveData, prefetchReviewLiveData } from "../review-data";
import { ReviewCommitsSection } from "../review-commits";

// R11-3: after a push, cloud Review showed the previous commits for about 14 s with nothing saying a newer one was
// being read. While a read started after a ref notice is in flight, Commits shows one placeholder row on top.
const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const LOCAL = "/Users/me/project";
const A = "a".repeat(40), B = "b".repeat(40), NOW = Date.now();
const pr = (headSha: string) => ({ number: 42, url: "https://github.com/o/r/pull/42", state: "ready", title: "t", body: "",
  authorLogin: "o", baseBranch: "main", headBranch: "f", headSha, mergeableState: "clean", isMergeable: true,
  createdAt: 1, updatedAt: 2, mergedAt: null }) as PR;
const commit = (sha: string) => ({ sha, abbreviatedSha: sha.slice(0, 7), message: `Commit ${sha[0]}`, authorName: "o",
  authorLogin: null, authorAvatarUrl: null, date: NOW - 60_000, coAuthors: [], additions: 1, deletions: 0,
  changedFiles: 1 }) satisfies PrCommitSummary;
const checks: PrChecksResult = { checks: [], deployments: [], total: 0, passed: 0, failed: 0, pending: 0 };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function source(cacheKey: string) {
  let head = A, commits: Promise<PrCommitSummary[]> = Promise.resolve([commit(A)]);
  const provider: ReviewProvider = { family: "github", hostOrigin: "github.com", cacheKey, hostLabel: "GitHub",
    capabilities: { reviewNoun: "pull request", mergeMethods: [] },
    authStatus: async () => ({ authenticated: true, login: "o" }),
    getPr: async () => pr(head), getChecks: async () => checks, getCommits: () => commits, getTimeline: async () => [],
    addComment: async () => ({ id: 1, url: "" }), merge: async () => ({ sha: "x" }), markReady: async () => pr(head) };
  return { provider, next(nextHead: string, nextCommits: Promise<PrCommitSummary[]>) { head = nextHead; commits = nextCommits; } };
}

describe("a commit being read after a push (cloud Review)", () => {
  let focused = true;
  beforeEach(() => { focused = true; vi.spyOn(document, "hasFocus").mockImplementation(() => focused); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("is marked incoming while the read after a ref notice is in flight, keeping the older rows, and cleared when it answers", async () => {
    const s = source("r11-3-answer");
    await prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    expect(peekReviewLiveData(s.provider, CLOUD, 42).commitsIncoming).toBe(false);
    const later = deferred<PrCommitSummary[]>();
    s.next(A, later.promise);
    invalidateWorkspacePrRefs([CLOUD]);
    const refresh = prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    await flush();
    expect(peekReviewLiveData(s.provider, CLOUD, 42)).toMatchObject({ commitsIncoming: true, commits: [commit(A)] });
    later.resolve([commit(B), commit(A)]);
    await refresh;
    expect(peekReviewLiveData(s.provider, CLOUD, 42)).toMatchObject({ commitsIncoming: false });
    expect(peekReviewLiveData(s.provider, CLOUD, 42).commits).toHaveLength(2);
  });

  it("is cleared when the read fails, and when it answers without a new commit", async () => {
    const s = source("r11-3-fail");
    await prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    const failing = deferred<PrCommitSummary[]>();
    s.next(A, failing.promise);
    invalidateWorkspacePrRefs([CLOUD]);
    const refresh = prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    await flush();
    expect(peekReviewLiveData(s.provider, CLOUD, 42).commitsIncoming).toBe(true);
    failing.reject(new Error("GitHub could not be reached."));
    await refresh;
    expect(peekReviewLiveData(s.provider, CLOUD, 42)).toMatchObject({ commitsIncoming: false, commits: [commit(A)] });
    s.next(A, Promise.resolve([commit(A)]));
    invalidateWorkspacePrRefs([CLOUD]);
    await prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    expect(peekReviewLiveData(s.provider, CLOUD, 42)).toMatchObject({ commitsIncoming: false, commits: [commit(A)] });
  });

  it("is not shown for a refresh without a ref notice, nor on the first load, nor for another PR's snapshot", async () => {
    const s = source("r11-3-plain");
    const first = deferred<PrCommitSummary[]>();
    s.next(A, first.promise);
    invalidateWorkspacePrRefs([CLOUD]);
    const cold = prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    await flush();
    expect(peekReviewLiveData(s.provider, CLOUD, 42).commitsIncoming).toBe(false);
    first.resolve([commit(A)]);
    await cold;
    const held = deferred<PrCommitSummary[]>();
    s.next(A, held.promise);
    const poll = prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    await flush();
    expect(peekReviewLiveData(s.provider, CLOUD, 42).commitsIncoming).toBe(false);
    expect(peekReviewLiveData(s.provider, CLOUD, 7).commitsIncoming).toBe(false);
    held.resolve([commit(A)]);
    await poll;
  });

  it("stays through a superseded read until its successor answers", async () => {
    const s = source("r11-3-successor");
    await prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    const stale = deferred<PrCommitSummary[]>();
    s.next(A, stale.promise);
    invalidateWorkspacePrRefs([CLOUD]);
    const first = prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    await flush();
    const fresh = deferred<PrCommitSummary[]>();
    s.next(B, fresh.promise);
    const second = prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    stale.resolve([commit(A)]);
    await flush();
    expect(peekReviewLiveData(s.provider, CLOUD, 42).commitsIncoming).toBe(true);
    fresh.resolve([commit(B), commit(A)]);
    await Promise.all([first, second]);
    expect(peekReviewLiveData(s.provider, CLOUD, 42)).toMatchObject({ commitsIncoming: false });
  });

  it("is cleared when a superseded read ends while the window is in the background (no successor runs)", async () => {
    const s = source("r11-3-hidden");
    await prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    const stale = deferred<PrCommitSummary[]>();
    s.next(A, stale.promise);
    invalidateWorkspacePrRefs([CLOUD]);
    const first = prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    await flush();
    const second = prefetchReviewLiveData(s.provider, CLOUD, 42, { force: true });
    focused = false;
    stale.resolve([commit(A)]);
    await Promise.all([first, second]);
    expect(peekReviewLiveData(s.provider, CLOUD, 42)).toMatchObject({ commitsIncoming: false, stale: true });
  });

  it("Local Review is unchanged: a ref change never marks a commit incoming", async () => {
    const s = source("r11-3-local");
    await prefetchReviewLiveData(s.provider, LOCAL, 42, { force: true });
    const later = deferred<PrCommitSummary[]>();
    s.next(A, later.promise);
    invalidateWorkspacePrRefs([LOCAL]);
    const refresh = prefetchReviewLiveData(s.provider, LOCAL, 42, { force: true });
    await flush();
    expect(peekReviewLiveData(s.provider, LOCAL, 42).commitsIncoming).toBe(false);
    later.resolve([commit(B), commit(A)]);
    await refresh;
  });
});

describe("the incoming commit's placeholder row", () => {
  let root: Root, host: HTMLDivElement;
  beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
  const render = (incoming: boolean | undefined) => act(async () => root.render(createElement(ReviewCommitsSection, {
    commits: [commit(A), commit(B)], loading: true, error: null, prUrl: null, onRetry: () => {}, ...(incoming === undefined ? {} : { incoming }) })));

  it("is one busy, textless row on top of the newest group; the group count and older rows are unchanged", async () => {
    await render(true);
    const group = host.querySelector("section")!;
    const placeholder = group.querySelector("[data-review-commit-incoming]")!;
    expect(placeholder).not.toBeNull();
    expect(host.querySelectorAll("[data-review-commit-incoming]")).toHaveLength(1);
    expect(placeholder.getAttribute("aria-busy")).toBe("true");
    expect(placeholder.textContent).toBe("");
    expect([...placeholder.querySelectorAll("[data-slot=skeleton]")].every(part => part.getAttribute("aria-hidden") === "true")).toBe(true);
    const rows = [...group.querySelectorAll("[data-review-commit], [data-review-commit-incoming]")];
    expect(rows[0]).toBe(placeholder);
    expect(rows.slice(1).map(row => row.getAttribute("data-review-commit"))).toEqual([A.slice(0, 7), B.slice(0, 7)]);
    expect(group.querySelector(".tabular-nums")?.textContent).toBe("2");
  });

  it("is absent without an incoming commit (Local never passes one)", async () => {
    await render(undefined);
    expect(host.querySelector("[data-review-commit-incoming]")).toBeNull();
    await render(false);
    expect(host.querySelector("[data-review-commit-incoming]")).toBeNull();
  });
});
