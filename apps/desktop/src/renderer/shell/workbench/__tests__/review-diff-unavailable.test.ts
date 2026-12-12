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
import {
  describeWorkbenchEmptyState,
  describeWorkbenchFailure,
  type WorkbenchSource,
} from "../tab-status-model";

const fixture = vi.hoisted(() => ({
  sources: [] as WorkbenchSource[],
  open: vi.fn(async (_url: string) => {}),
}));
vi.mock("../tab-status", async (original) => ({
  ...await original<typeof import("../tab-status")>(),
  useWorkbenchStatusSource: (source: WorkbenchSource) => {
    if (source.primary) fixture.sources.push(source);
    return true;
  },
  WorkbenchEmptyState: () => null,
  WorkbenchTabToolbar: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../../../platform/app", async (original) => ({
  ...await original<typeof import("../../../platform/app")>(),
  shellOpenUrl: fixture.open,
}));
vi.mock("@/renderer/features/code-review/use-github-review", () => ({
  useGithubReview: () => ({ source: undefined, snapshot: undefined, refresh: async () => {}, error: undefined, notice: undefined }),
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

const { WorkbenchTabBanner } = await vi.importActual<typeof import("../tab-status")>("../tab-status");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const LOCAL = "local-review-workspace";
const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const PR_URL = "https://github.com/owner/repo/pull/42";
const pr: PR = {
  number: 42, url: PR_URL, state: "ready", title: "Change", body: "", authorLogin: "octocat",
  baseBranch: "main", headBranch: "feature", mergeableState: "clean", isMergeable: true, createdAt: 1, updatedAt: 2, mergedAt: null,
};

function provider(cacheKey: string, getDiff: ReviewProvider["getDiff"], retryDiff = vi.fn()): ReviewProvider {
  return {
    family: "github", hostOrigin: "github.com", cacheKey, hostLabel: "GitHub",
    capabilities: { reviewNoun: "pull request", mergeMethods: [] },
    authStatus: async () => ({ authenticated: true, login: "octocat" }),
    getPr: async () => pr,
    getChecks: async () => ({ checks: [], deployments: [], total: 0, passed: 0, failed: 0, pending: 0 }),
    getCommits: async () => [], getTimeline: async () => [], getDiff, retryDiff,
    addComment: async () => ({ id: 1, url: "" }), merge: async () => ({ sha: "abc" }), markReady: async () => pr,
  };
}

/** Mount the real Review body until its published-diff read settles; return its primary source as the frame sees it. */
async function reviewChanges(review: ReviewProvider, workspaceId: string) {
  await prefetchReviewLiveData(review, workspaceId, 42, { force: true });
  fixture.sources.length = 0;
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(ReviewView, {
    provider: review, workspaceId, cwd: workspaceId, baseBranch: "main", branch: "feature", prNumber: 42, prUrl: null,
    repoSlug: "owner/repo", refreshKey: 0, active: true, agentWorking: false, sub: "changes", onSubChange: () => {},
  })));
  await act(async () => { await Promise.resolve(); });
  const source = fixture.sources.at(-1)!;
  return { source, status: describeWorkbenchFailure("review", source.error), unmount: () => act(async () => root.unmount()) };
}

afterEach(() => {
  for (const id of [LOCAL, CLOUD]) forgetPrCachesForWorkspace(id);
  fixture.open.mockClear();
});

describe("Review of a cloud PR diff GitHub can't produce", () => {
  it.each([
    ["too_large", "Diff too large to show."],
    ["diff_unavailable", "GitHub can't show this diff."],
  ] as const)("names %s, opens the pull request on GitHub and keeps an explicit Retry", async (category, message) => {
    const retryDiff = vi.fn();
    const refused = Object.assign(new Error(category === "too_large"
      ? "GitHub reports this pull request's diff is too large."
      : "GitHub can't produce this pull request's diff."), { code: "GITHUB_DIFF_UNAVAILABLE", category });
    const { source, status, unmount } = await reviewChanges(
      provider(`github:diff-${category}`, async () => { throw refused; }, retryDiff), CLOUD);
    try {
      expect(status).toMatchObject({ tone: "error", message, action: "Retry" });
      expect(`${status.message}\n${status.diagnostic}`).not.toMatch(/reach|connect|network/i);
      expect(status.command?.label).toBe("Open on GitHub");
      expect(describeWorkbenchEmptyState("review", status)).toBe("View the changes on GitHub.");

      // The banner offers Retry, then the pull request on GitHub.
      const host = document.createElement("div");
      const retry = vi.fn(() => source.retry?.({ explicit: true }));
      const banner = createRoot(host);
      await act(async () => banner.render(React.createElement(WorkbenchTabBanner, {
        status, active: true, busy: false, retry, type: "review",
        noticeAction: { ...status.command!, busyLabel: status.command!.label, busy: false },
      })));
      const buttons = [...host.querySelectorAll("button")];
      expect(buttons.map((button) => button.textContent)).toEqual(["Retry", "Open on GitHub"]);
      await act(async () => buttons[1]!.click());
      expect(fixture.open).toHaveBeenCalledExactlyOnceWith(PR_URL);
      expect(retryDiff).not.toHaveBeenCalled();
      await act(async () => buttons[0]!.click());
      expect(retry).toHaveBeenCalledOnce();
      expect(retryDiff).toHaveBeenCalledExactlyOnceWith({ workspaceId: CLOUD, hostOrigin: "github.com", reviewRef: "42" });
      await act(async () => banner.unmount());
    } finally {
      await unmount();
    }
  });

  it("keeps a Local diff failure's generic copy and Retry", async () => {
    const { status, unmount } = await reviewChanges(
      provider("github:diff-local", async () => { throw new Error("engine disconnected"); }), LOCAL);
    try {
      expect(status).toMatchObject({ tone: "error", message: "Couldn't load the review.", action: "Retry" });
      expect(status.command).toBeUndefined();
      expect(describeWorkbenchEmptyState("review", status)).toBe("Retry to load the review.");
    } finally {
      await unmount();
    }
  });
});
