// @vitest-environment jsdom
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PR } from "../../../platform/git";
import { forgetPrCachesForWorkspace } from "../../pr/pr-cache-forget";
import type { ReviewProvider } from "../../pr/review-provider";
import { prefetchReviewLiveData } from "../tabs/review-data";
import { ReviewView } from "../tabs/review-tab";

const inline = vi.hoisted(() => ({ snapshot: undefined as { headSha: string; baseSha: string; threads: never[] } | undefined }));
vi.mock("../tab-status", () => ({
  useWorkbenchStatusSource: () => true,
  WorkbenchEmptyState: () => null,
  WorkbenchTabToolbar: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/renderer/features/code-review/use-github-review", () => ({
  useGithubReview: () => ({ source: undefined, snapshot: inline.snapshot, refresh: async () => {}, error: undefined, notice: undefined }),
}));
vi.mock("@/renderer/state/store", () => ({
  useWorkspaceStore: (select: (state: { activeChatId: null; chats: never[] }) => unknown) => select({ activeChatId: null, chats: [] }),
  useWorkspaceDispatch: () => () => {},
}));
vi.mock("@/renderer/state/use-projects", () => ({ notifyWorkspacesChanged: () => {} }));
vi.mock("@/renderer/features/agent/markdown", () => ({ renderMarkdown: () => "" }));
vi.mock("../../scroll-memory", () => ({ useScrollMemoryRef: () => () => {} }));
vi.mock("../../pr/pr-island-state-store", () => ({ usePrIslandKind: () => null }));
vi.mock("../tabs/review-changes", () => ({ ReviewChangesSection: () => null }));
vi.mock("../tabs/review-commits", () => ({ ReviewCommitsSection: () => null }));
vi.mock("../tabs/review-checks", () => ({ ReviewChecksSection: () => null }));
vi.mock("../tabs/review-timeline", () => ({ ReviewTimelineSection: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const H = "a".repeat(40), B1 = "b".repeat(40), B2 = "c".repeat(40);
const pr = (baseSha: string): PR => ({
  number: 42, url: "https://github.com/owner/repo/pull/42", state: "ready", title: "Change", body: "", authorLogin: "octocat",
  baseBranch: "main", headBranch: "feature", mergeableState: "clean", isMergeable: true, createdAt: 1, updatedAt: 2, mergedAt: null,
  headSha: H, baseSha,
});

afterEach(() => { forgetPrCachesForWorkspace(CLOUD); inline.snapshot = undefined; });

describe("Review's published diff after a base-only update", () => {
  it.each(["status first", "inline review first"] as const)(
    "reads a diff that failed at the old base once more when the base moves (%s)", async order => {
      let base = B1;
      const getDiff = vi.fn(async () => {
        if (base === B1) throw Object.assign(new Error("GitHub could not be reached. Try again."), { code: "GITHUB_DIFF_UNAVAILABLE" });
        return { headSha: H, baseSha: base, patch: "" };
      });
      const provider: ReviewProvider = {
        family: "github", hostOrigin: "github.com", cacheKey: `github:base-${order}`, hostLabel: "GitHub",
        capabilities: { reviewNoun: "pull request", mergeMethods: [] },
        authStatus: async () => ({ authenticated: true, login: "octocat" }),
        getPr: async () => pr(base),
        getChecks: async () => ({ checks: [], deployments: [], total: 0, passed: 0, failed: 0, pending: 0 }),
        getCommits: async () => [], getTimeline: async () => [], getDiff,
        addComment: async () => ({ id: 1, url: "" }), merge: async () => ({ sha: "abc" }), markReady: async () => pr(base),
      };
      inline.snapshot = { headSha: H, baseSha: B1, threads: [] };
      await prefetchReviewLiveData(provider, CLOUD, 42, { force: true });
      const root = createRoot(document.createElement("div"));
      const render = () => act(async () => root.render(React.createElement(ReviewView, {
        provider, workspaceId: CLOUD, cwd: CLOUD, baseBranch: "main", branch: "feature", prNumber: 42, prUrl: null,
        repoSlug: "owner/repo", refreshKey: 0, active: true, agentWorking: false, sub: "changes", onSubChange: () => {},
      })));
      try {
        await render();
        expect(getDiff).toHaveBeenCalledTimes(1);
        base = B2;
        const status = async () => { await act(async () => { await prefetchReviewLiveData(provider, CLOUD, 42, { force: true }); }); };
        const review = async () => { inline.snapshot = { headSha: H, baseSha: B2, threads: [] }; await render(); };
        const [first, second] = order === "status first" ? [status, review] : [review, status];
        // Whichever reports the new base first reads the diff again; the other one, agreeing, does not.
        await first();
        expect(getDiff).toHaveBeenCalledTimes(2);
        await expect(getDiff.mock.results[1]!.value).resolves.toMatchObject({ baseSha: B2 });
        await second();
        expect(getDiff).toHaveBeenCalledTimes(2);
      } finally {
        await act(async () => root.unmount());
      }
    });
});
