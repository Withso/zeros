// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PR } from "../../../../platform/git";
import { resetAutoFixForTesting, startAutoFix } from "../../../pr/auto-fix";
import { forgetPrCachesForWorkspace } from "../../../pr/pr-cache-forget";
import type { ReviewProvider } from "../../../pr/review-provider";
import { triggerGitRefresh } from "../../../use-git-refresh-key";
import { prefetchReviewLiveData } from "../review-data";
import { ReviewHeader } from "../review-overview";
import { ReviewView } from "../review-tab";

const open = vi.hoisted(() => ({ activeChatId: null as string | null, chats: [{ id: "chat", folder: "/work" }, { id: "terminal", folder: "/work", kind: "terminal" }] }));
vi.mock("../../tab-status", () => ({
  useWorkbenchStatusSource: () => true, WorkbenchEmptyState: () => null, WorkbenchTabToolbar: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/renderer/features/code-review/use-github-review", () => ({
  useGithubReview: () => ({ source: undefined, snapshot: undefined, refresh: async () => {}, error: undefined, notice: undefined }),
}));
vi.mock("@/renderer/state/store", () => ({
  useWorkspaceStore: (select: (state: typeof open) => unknown) => select(open), useWorkspaceDispatch: () => () => {},
}));
vi.mock("@/renderer/state/use-projects", () => ({ notifyWorkspacesChanged: () => {}, notifyWorkspacesChangedForIds: () => {} }));
const git = vi.hoisted(() => ({ branch: "fix-login" as string | null, inspected: [] as string[] }));
vi.mock("../../../../platform/git", async (original) => ({ ...await original<object>(),
  workspaceInspectFolder: async (folder: string) => { git.inspected.push(folder); return { isRepo: true, hasCommits: true, branch: git.branch }; } }));
vi.mock("@/renderer/features/agent/markdown", () => ({ renderMarkdown: () => "" }));
vi.mock("../../../scroll-memory", () => ({ useScrollMemoryRef: () => () => {} }));
vi.mock("../../../pr/pr-island-state-store", () => ({ usePrIslandKind: () => null }));
vi.mock("../review-changes", () => ({ ReviewChangesSection: () => null }));
vi.mock("../review-commits", () => ({ ReviewCommitsSection: () => null }));
vi.mock("../review-checks", () => ({ ReviewChecksSection: () => null }));
vi.mock("../review-timeline", () => ({ ReviewTimelineSection: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const pr = (state = "ready") => ({
  body: "", mergeableState: "clean", isMergeable: true, mergedAt: null, headSha: "a".repeat(40), baseSha: "b".repeat(40),
  state, number: 42, title: "Fix login redirect loop", createdAt: Date.now(), updatedAt: Date.now(), headBranch: "fix-login", baseBranch: "main",
  authorLogin: "contributor", authorAvatarUrl: null, url: "https://github.com/fixture/repository/pull/42",
}) as unknown as PR;

async function render(autoFix: { state: "on" | "off"; onChange: (on: boolean) => void } | null, state?: string) {
  await act(async () => root.render(createElement(ReviewHeader, {
    pr: pr(state), repoSlug: null, hostLabel: "GitHub", prUrl: null, changes: null, onRefresh: () => {}, autoFix,
    deployments: [{ environment: "Preview", state: "success", description: null, url: "https://preview.example.test" }],
  })));
  return host.querySelector<HTMLButtonElement>("[role=switch]");
}

it("has the switch left of View deployment, named by its words", async () => {
  const onChange = vi.fn(), off = await render({ state: "off", onChange });
  expect(off!.closest("label")!.textContent).toBe("Auto-fix");
  expect(off!.getAttribute("aria-checked")).toBe("false");
  const header = host.querySelector("[data-review-header]")!;
  expect(off!.compareDocumentPosition(header.querySelector("[data-review-view-deployment]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await act(async () => off!.click());
  expect(onChange.mock.calls).toEqual([[true]]);
  const on = await render({ state: "on", onChange });
  expect(on!.getAttribute("aria-checked")).toBe("true");
  await act(async () => on!.click());
  expect(onChange.mock.calls).toEqual([[true], [false]]);
});

it("leaves the two icon buttons in the first row, whatever wraps beside them", async () => {
  await render({ state: "off", onChange: () => {} });
  const row = host.querySelector("[data-review-header]")!.firstElementChild!, more = row.querySelector('[aria-label^="More"]')!;
  const icons = [...row.children].find((part) => part.contains(more))!;
  expect(icons.querySelectorAll("a,button")).toHaveLength(2);
  expect(icons.className).toContain("shrink-0");
  expect(icons.className).not.toContain("flex-wrap");
});

it("isn't there without Auto-fix, or for a merged or closed pull request", async () => {
  expect(await render(null)).toBeNull();
  const autoFix = { state: "on" as const, onChange: () => {} };
  for (const state of ["merged", "closed"]) expect(await render(autoFix, state)).toBeNull();
  for (const state of ["draft", "ready"]) expect(await render(autoFix, state)).not.toBeNull();
});

async function review(workspaceId: string, state?: string) {
  const provider: ReviewProvider = {
    family: "github", hostOrigin: "github.com", cacheKey: `github:auto-fix-${workspaceId}-${state}`, hostLabel: "GitHub",
    capabilities: { reviewNoun: "pull request", mergeMethods: [] },
    authStatus: async () => ({ authenticated: true, login: "octocat" }), getPr: async () => pr(state),
    getChecks: async () => ({ checks: [], deployments: [], total: 0, passed: 0, failed: 0, pending: 0 }),
    getCommits: async () => [], getTimeline: async () => [], getDiff: async () => ({ headSha: "a", baseSha: "b", patch: "" }),
    addComment: async () => ({ id: 1, url: "" }), merge: async () => ({ sha: "abc" }), markReady: async () => pr(),
  };
  await prefetchReviewLiveData(provider, workspaceId, 42, { force: true });
  await act(async () => root.render(createElement(ReviewView, {
    key: `${workspaceId}${state}`, provider, workspaceId, cwd: workspaceId, baseBranch: "main", branch: "fix-login", prNumber: 42, prUrl: null, repoSlug: "o/r", refreshKey: 0,
    active: true, agentWorking: false, sub: "activity", onSubChange: () => {},
  })));
  return host.querySelector<HTMLButtonElement>("[role=switch]");
}

it("says only Auto-fix, whether it is on, off or paused, and a press turns a paused one on again", async () => {
  const set = vi.fn(async () => [{ workspaceId: "ws", prNumber: 42, chatId: "chat", paused: false }]);
  for (const rows of [[], [false], [true]]) {
    const stop = startAutoFix({ executionIdentity: { kind: "local" }, status: "connected", on: () => () => {}, onStatusChange: () => () => {} } as never,
      { list: async () => rows.map((paused) => ({ workspaceId: "ws", prNumber: 42, chatId: "chat", paused })), set, again: async () => {} });
    try {
      const button = await review("ws"), [label] = button!.labels;
      expect(button!.getAttribute("aria-checked")).toBe(String(rows[0] === false));
      expect(label!.textContent).toBe("Auto-fix");
      // Neither another name for a screen reader nor a tooltip.
      for (const part of [label!, ...label!.querySelectorAll("*")])
        for (const name of ["title", "aria-label", "aria-labelledby", "aria-describedby", "aria-description"]) expect(part.hasAttribute(name)).toBe(false);
      await act(async () => button!.focus());
      expect(document.querySelector("[role=tooltip]")).toBeNull();
      expect(document.body.innerHTML).not.toMatch(/paused/i);
      if (!rows[0]) continue;
      await act(async () => button!.click());
      expect(set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId: "ws", prNumber: 42, on: true }));
      expect(button!.getAttribute("aria-checked")).toBe("true");
    } finally {
      stop();
      resetAutoFixForTesting();
      forgetPrCachesForWorkspace("ws");
      git.inspected.length = 0;
      await act(async () => root.render(null));
    }
  }
});

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

it("is there for this Mac's open pull requests only, and hands the open chat over", async () => {
  const set = vi.fn(async (change: { workspaceId: string; prNumber: number; chatId: string | null; on: boolean }) => {
    if (!change.chatId) throw Object.assign(new Error("Open or start a chat in this workspace first."), { code: "VALIDATION_FAILED" });
    return change.on ? [{ workspaceId: "ws", prNumber: 42, chatId: change.chatId, paused: false }] : [];
  });
  const stop = startAutoFix({ executionIdentity: { kind: "local" }, status: "connected", on: () => () => {}, onStatusChange: () => () => {} } as never, { list: async () => [], set, again: async () => {} });
  try {
    expect(await review(CLOUD)).toBeNull();
    expect(git.inspected).toEqual([]);
    expect(await review("ws", "merged")).toBeNull();
    // A terminal can't take a note: nothing is switched on.
    open.activeChatId = "terminal";
    const without = await review("ws");
    await act(async () => without!.click());
    expect(without!.getAttribute("aria-checked")).toBe("false");
    await act(async () => root.render(null));
    open.activeChatId = "chat";
    const off = await review("ws");
    await act(async () => off!.click());
    expect(off!.getAttribute("aria-checked")).toBe("true");
    expect(set.mock.calls.map(([change]) => change)).toEqual([
      { workspaceId: "ws", prNumber: 42, chatId: null, on: true }, { workspaceId: "ws", prNumber: 42, chatId: "chat", on: true },
    ]);
    // A rebase that stopped, for example.
    git.branch = null;
    await act(async () => triggerGitRefresh("ws"));
    expect(host.querySelector("[role=switch]")).toBeNull();
    git.branch = "fix-login";
    await act(async () => triggerGitRefresh("ws"));
    expect(host.querySelector("[role=switch]")!.getAttribute("aria-checked")).toBe("true");
  } finally {
    stop();
    resetAutoFixForTesting();
    for (const id of [CLOUD, "ws"]) forgetPrCachesForWorkspace(id);
  }
});
