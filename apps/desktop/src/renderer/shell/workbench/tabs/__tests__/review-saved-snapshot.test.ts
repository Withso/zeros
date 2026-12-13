import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PR, PrChecksResult, PrCommitSummary, PrTimelineItem } from "../../../../platform/git";
import type { ReviewProvider } from "../../../pr/review-provider";

// A relaunch is a fresh module graph over the same storage.
const backing = new Map<string, string>();
const storage = {
  getItem: (key: string) => backing.get(key) ?? null,
  setItem: (key: string, value: string) => void backing.set(key, String(value)),
  removeItem: (key: string) => void backing.delete(key),
};

async function launch(owner: string | null = "fixture-owner") {
  vi.resetModules();
  const presentation = await import("../../../../platform/account-presentation-cache");
  if (owner) presentation.bindAccountPresentationOwner(owner);
  return {
    data: await import("../review-data"),
    saved: await import("../review-saved-snapshot"),
    forget: await import("../../../pr/pr-cache-forget"),
    presentation,
  };
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const placements = ["personal-workspace", "organization-local-workspace", cloud];

const pr = (title: string, body = "Saved description"): PR => ({
  number: 42, url: "https://github.com/acme/app/pull/42", state: "ready", title, body, authorLogin: "contributor",
  baseBranch: "main", headBranch: "topic", headSha: "a".repeat(40), mergeableState: "clean", isMergeable: true,
  createdAt: 1, updatedAt: 2, mergedAt: null,
});
const checks: PrChecksResult = {
  checks: [{ name: "build", status: "completed", conclusion: "success", detailsUrl: null, startedAt: 1, completedAt: 2 }],
  deployments: [], total: 1, passed: 1, failed: 0, pending: 0,
};
const commits: PrCommitSummary[] = [{
  sha: "a".repeat(40), abbreviatedSha: "aaaaaaa", message: "Add topic", authorName: "Contributor", authorLogin: null,
  authorAvatarUrl: null, date: 1, coAuthors: [], additions: 1, deletions: 0, changedFiles: 1,
}];
const timeline: PrTimelineItem[] = [{
  kind: "comment", id: 7, author: "reviewer", authorAvatarUrl: null, state: "", body: "Looks good", url: null, createdAt: 3,
}];

function provider(overrides: Partial<ReviewProvider> = {}): ReviewProvider {
  return { family: "github", hostOrigin: "github.com", hostLabel: "GitHub", cacheKey: "github:github.com",
    capabilities: { reviewNoun: "pull request", mergeMethods: [] },
    authStatus: vi.fn(async () => ({ authenticated: true, login: "contributor" })),
    getPr: vi.fn(async () => pr("Saved title")), getChecks: vi.fn(async () => checks),
    getCommits: vi.fn(async () => commits), getTimeline: vi.fn(async () => timeline),
    addComment: async () => ({ id: 1, url: "" }), merge: async () => ({ sha: "abc" }), markReady: async () => pr("Saved title"),
    ...overrides } as ReviewProvider;
}

beforeEach(() => {
  backing.clear();
  vi.stubGlobal("window", { localStorage: storage, setTimeout, clearTimeout, dispatchEvent: () => true,
    addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("localStorage", storage);
});
afterEach(() => { vi.unstubAllGlobals(); });

it.each(placements)("shows the last confirmed PR at once after a relaunch, then the fresh read, for %s", async (workspaceId) => {
  const first = await launch();
  await first.data.prefetchReviewLiveData(provider(), workspaceId, 42);

  const { data } = await launch();
  const restored = data.peekReviewLiveData(provider(), workspaceId, 42);
  expect(restored).toMatchObject({ pr: { title: "Saved title", body: "Saved description" }, checks, commits, timeline, loadedAt: 0 });
  expect(restored.restoredAt).toBeGreaterThan(0);

  const held = deferred<PR>();
  const source = provider({ getPr: vi.fn(() => held.promise) });
  const pending = data.prefetchReviewLiveData(source, workspaceId, 42);
  await flush();
  expect(source.getPr).toHaveBeenCalledOnce();
  expect(data.peekReviewLiveData(source, workspaceId, 42).pr?.title).toBe("Saved title");
  held.resolve(pr("Fresh title"));
  await pending;
  expect(data.peekReviewLiveData(source, workspaceId, 42)).toMatchObject({ pr: { title: "Fresh title" }, restoredAt: 0 });
});

it.each(placements)("keeps the saved copy marked as saved when GitHub cannot be read for %s", async (workspaceId) => {
  await (await launch()).data.prefetchReviewLiveData(provider(), workspaceId, 42);
  const { data } = await launch();
  const source = provider({ getPr: vi.fn(async () => { throw new Error("offline"); }) });
  await data.prefetchReviewLiveData(source, workspaceId, 42);
  const snap = data.peekReviewLiveData(source, workspaceId, 42);
  expect(snap.pr?.title).toBe("Saved title");
  expect(snap.error).toBeInstanceOf(Error);
  expect(snap.restoredAt).toBeGreaterThan(0);
});

it.each(placements)("forgets a deleted workspace's saved copy for %s", async (workspaceId) => {
  await (await launch()).data.prefetchReviewLiveData(provider(), workspaceId, 42);
  const second = await launch();
  expect(second.data.peekReviewLiveData(provider(), workspaceId, 42).pr).not.toBeNull();
  second.forget.forgetPrCachesForWorkspace(workspaceId);
  expect(second.data.peekReviewLiveData(provider(), workspaceId, 42).pr).toBeNull();
  const { data } = await launch();
  expect(data.peekReviewLiveData(provider(), workspaceId, 42).pr).toBeNull();
});

it("retires cloud copies on sign-out and keeps them from another account", async () => {
  await (await launch()).data.prefetchReviewLiveData(provider(), cloud, 42);
  expect((await launch("another-owner")).data.peekReviewLiveData(provider(), cloud, 42).pr).toBeNull();

  await (await launch()).data.prefetchReviewLiveData(provider(), cloud, 42);
  (await launch()).presentation.bindAccountPresentationOwner(null);
  expect((await launch()).data.peekReviewLiveData(provider(), cloud, 42).pr).toBeNull();
});

it("never saves an optimistic comment, and bounds what it keeps", async () => {
  const { saved } = await launch();
  saved.saveReviewSnapshot("k#local#42", "local", {
    pr: pr("Title"), checks, commits,
    timeline: [...timeline, { ...timeline[0], id: -1, body: "posting", optimistic: true }],
  });
  expect(saved.readSavedReviewSnapshot("k#local#42", "local", 42)?.timeline).toEqual(timeline);

  const long = "x".repeat(saved.SAVED_REVIEW_MAX_ENTRY_CHARS);
  saved.saveReviewSnapshot("k#local#42", "local", {
    pr: pr("Title"), checks, commits, timeline: [{ ...timeline[0], body: long }],
  });
  expect(saved.readSavedReviewSnapshot("k#local#42", "local", 42)).toMatchObject({ checks, commits: null, timeline: null });
  saved.saveReviewSnapshot("k#local#42", "local", { pr: pr("Title", long), checks, commits, timeline });
  expect(saved.readSavedReviewSnapshot("k#local#42", "local", 42)).toBeNull();

  for (let n = 0; n <= saved.SAVED_REVIEW_MAX_ENTRIES; n++)
    saved.saveReviewSnapshot(`k#local-${n}#42`, `local-${n}`, { pr: pr("Title"), checks, commits, timeline });
  saved.reloadSavedReviewSnapshotsForTesting();
  expect(saved.readSavedReviewSnapshot("k#local-0#42", "local-0", 42)).toBeNull();
  expect(saved.readSavedReviewSnapshot(`k#local-${saved.SAVED_REVIEW_MAX_ENTRIES}#42`, `local-${saved.SAVED_REVIEW_MAX_ENTRIES}`, 42))
    .not.toBeNull();
});

it("ignores a malformed saved document", async () => {
  backing.set("zeros.review.saved-snapshots.v1", JSON.stringify([
    { key: "k#local#42", workspaceId: "local", at: 1, pr: { number: 42 }, checks: null, commits: null, timeline: null },
  ]));
  const { saved } = await launch();
  expect(saved.readSavedReviewSnapshot("k#local#42", "local", 42)).toBeNull();
  backing.set("zeros.review.saved-snapshots.v1", "{not json");
  saved.reloadSavedReviewSnapshotsForTesting();
  expect(saved.readSavedReviewSnapshot("k#local#42", "local", 42)).toBeNull();
});
