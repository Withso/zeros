// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../../../platform/git";
import { PrStatusIsland } from "../pr-status-island";
import { PR_STATUS_FULL_POLL_MS } from "../pr-status-refresh";

const calls = vi.hoisted(() => ({
  push: vi.fn(),
  error: vi.fn(),
  archive: vi.fn(),
  archiveOnMerge: false,
  merged: false,
  getPr: vi.fn(async () => ({
    number: 1,
    state: calls.merged ? "merged" : "ready",
    mergeableState: "clean",
    isMergeable: true,
    headSha: "f".repeat(40),
    headBranch: "feature",
    baseBranch: "main",
  })),
  gitStatus: vi.fn(async () => ({ ahead: 1, behind: 0, conflicted: [] })),
}));
vi.mock("../../../platform/git", async importOriginal => ({
  ...await importOriginal<typeof import("../../../platform/git")>(),
  gitPush: calls.push,
  ghPrGet: calls.getPr,
  ghPrChecks: vi.fn(async () => null),
}));
vi.mock("../../../platform/use-cloud-github-pr", async () => ({
  useCloudGithubPrDocument: () => ({ status: "ready" }),
  useCloudGithubPrScope: (await import("../../../platform/cloud-github-pr-scope")).useCloudGithubPrScope,
}));
vi.mock("../../workbench/tabs/changes-tab", () => ({
  changeCountsForGeneration: vi.fn(async () => ({ uncommitted: 0 })),
  statusForGeneration: calls.gitStatus,
}));
vi.mock("../../../shared/ui/primitives/elements", async importOriginal => ({
  ...await importOriginal<typeof import("../../../shared/ui/primitives/elements")>(),
  toast: { error: calls.error },
}));
vi.mock("../../../state/use-document-active", () => ({ useDocumentActive: (active: boolean) => active }));
vi.mock("../../../state/archive-actions", () => ({ useArchiveWorkspace: () => calls.archive }));
vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));
vi.mock("../../../features/settings/use-settings", () => ({
  useResolvedSettings: () => ({ resolved: { effective: { git: { archive_on_merge: calls.archiveOnMerge } } } }),
}));
vi.mock("../use-open-review-tab", () => ({ useShowReviewTab: () => vi.fn() }));
vi.mock("../use-send-to-active-chat", () => ({ useSendToActiveChat: () => vi.fn() }));
vi.mock("../use-agent-working", () => ({ useWorkspaceAgentWorking: () => false }));

it.each(["never", "after failure", "before failure"] as const)("reports an unverified Cloud push (owner switch: %s)", async switchOwner => {
  const workspaceId = "00000000-0000-4000-8000-000000000001";
  const workspaceFor = (organization: number) => {
    const id = cloudWorkspaceKey({
      organizationId: `00000000-0000-4000-8000-00000000000${organization}`, workspaceId,
    });
    return { id, path: id, branch: "feature", baseBranch: "main", prNumber: 1, prState: "ready" } as Workspace;
  };
  const workspace = workspaceFor(switchOwner === "never" ? 3 : 2);
  let rejectPush!: (error: Error) => void;
  const pushResult = new Promise<unknown>((_resolve, reject) => { rejectPush = reject; });
  const error = Object.assign(new Error("Couldn't check the repository. Try again."), {
    code: "FIRST_PUSH_PROBE_UNAVAILABLE",
  });
  calls.push.mockReset().mockReturnValueOnce(pushResult)
    .mockResolvedValue({ remoteRef: "origin/feature", ahead: 0, behind: 0 });
  calls.error.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (current: Workspace) => act(async () => root.render(createElement(PrStatusIsland, {
    workspace: current, active: true, localDesktop: false, presentation: "git-status",
  })));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await render(workspace);
    const push = [...container.querySelectorAll("button")].find(button => button.textContent === "Push");
    expect(push).toBeDefined();
    await act(async () => push!.click());
    if (switchOwner === "before failure") await render(workspaceFor(4));
    await act(async () => rejectPush(error));
    if (switchOwner === "before failure") {
      expect(calls.error).toHaveBeenCalledExactlyOnceWith(error.message);
      expect(calls.push).toHaveBeenCalledOnce();
      return;
    }
    expect(calls.error).toHaveBeenCalledExactlyOnceWith("Couldn't check the repository. Try again.", {
      action: { label: "Retry", onClick: expect.any(Function) },
    });
    const retry = calls.error.mock.calls[0]![1].action.onClick;
    if (switchOwner === "after failure") await render(workspaceFor(4));
    await act(async () => retry());
    expect(calls.push.mock.calls).toEqual(Array.from({ length: switchOwner === "never" ? 2 : 1 }, () => [{ workspaceId: workspace.id }]));
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("does not submit a merged Local archive until the owner enables Archive on merge", async () => {
  const workspace = { id: "merged-local", path: "/fixture/checkout", repoRoot: "/fixture/root", branch: "feature",
    baseBranch: "main", prNumber: 1, prState: "merged" } as Workspace;
  const root = createRoot(document.createElement("div"));
  const render = () => act(async () => root.render(createElement(PrStatusIsland, { workspace, active: true, localDesktop: true })));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls.merged = true;
  try {
    await render();
    expect(calls.archive).not.toHaveBeenCalled();
    calls.archiveOnMerge = true;
    await render();
    expect(calls.archive).toHaveBeenCalledExactlyOnceWith(workspace, expect.objectContaining({
      mergedPullRequest: { head: "f".repeat(40), number: 1 },
    }));
  } finally {
    calls.merged = false;
    calls.archiveOnMerge = false;
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("waits with a Local archive until the merge check moved the row on, when the engine saw the merge first", async () => {
  const recorded = { id: "merged-first-by-engine", path: "/fixture/checkout", repoRoot: "/fixture/root", branch: "feature",
    baseBranch: "main", prNumber: 1, prState: "merged", status: "in-review" } as Workspace;
  const root = createRoot(document.createElement("div"));
  const render = (workspace: Workspace) => act(async () => root.render(createElement(PrStatusIsland, { workspace, active: true, localDesktop: true })));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls.archive.mockClear();
  calls.merged = true;
  calls.archiveOnMerge = true;
  try {
    await render(recorded);
    expect(calls.archive).not.toHaveBeenCalled();
    await render({ ...recorded, status: "done" });
    expect(calls.archive).toHaveBeenCalledOnce();
  } finally {
    calls.merged = false;
    calls.archiveOnMerge = false;
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["Local", "Cloud"] as const)("does not show up to date while a conflicting PR loads (%s)", async placement => {
  const confirmedPr = {
    number: 1,
    state: "ready",
    mergeableState: "dirty",
    isMergeable: false,
    headSha: "a".repeat(40),
    headBranch: "feature",
    baseBranch: "main",
  };
  let resolvePr!: (pr: Awaited<ReturnType<typeof calls.getPr>>) => void;
  const pendingPr = new Promise<Awaited<ReturnType<typeof calls.getPr>>>(resolve => { resolvePr = resolve; });
  calls.getPr.mockReset().mockReturnValueOnce(pendingPr).mockResolvedValue(confirmedPr);
  calls.gitStatus.mockReset().mockResolvedValue({ ahead: 0, behind: 0, conflicted: [] });

  const workspaceId = "00000000-0000-4000-8000-000000000091";
  const cloudId = cloudWorkspaceKey({
    organizationId: "00000000-0000-4000-8000-000000000092",
    workspaceId,
  });
  const workspace = (placement === "Local"
    ? { id: `review-loading-${workspaceId}`, path: "/fixture/checkout", repoRoot: "/fixture/root" }
    : { id: cloudId, path: cloudId, placement: "cloud" }) as Workspace;
  Object.assign(workspace, { branch: "feature", baseBranch: "main", prNumber: 1, prState: "ready" });
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => act(async () => root.render(createElement(PrStatusIsland, {
    workspace,
    active: true,
    localDesktop: placement === "Local",
    presentation: "git-status",
  })));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await render();
    expect(container.querySelector('[data-review-git-status="loading"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Branch is up to date");

    await act(async () => {
      resolvePr(confirmedPr);
      await pendingPr;
    });
    expect(container.querySelector('[data-review-git-status="merge-conflicts"]')).not.toBeNull();
    expect(container.textContent).toContain("Conflicts with the base branch");
    expect(container.textContent).not.toContain("Branch is up to date");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["Local", "Cloud"] as const)("shows settled GitHub read failure as unavailable, then recovers on refresh (%s)", async placement => {
  vi.useFakeTimers();
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  let rejectPr!: (error: Error) => void;
  const failedPr = new Promise<Awaited<ReturnType<typeof calls.getPr>>>((_resolve, reject) => { rejectPr = reject; });
  const conflictPr = {
    number: 1,
    state: "ready",
    mergeableState: "dirty",
    isMergeable: false,
    headSha: "d".repeat(40),
    headBranch: "feature",
    baseBranch: "main",
  };
  calls.getPr.mockReset().mockReturnValueOnce(failedPr).mockResolvedValue(conflictPr);
  calls.gitStatus.mockReset().mockResolvedValue({ ahead: 0, behind: 0, conflicted: [] });

  const workspaceId = "00000000-0000-4000-8000-000000000191";
  const cloudId = cloudWorkspaceKey({
    organizationId: "00000000-0000-4000-8000-000000000192",
    workspaceId,
  });
  const workspace = (placement === "Local"
    ? { id: `github-failure-${workspaceId}`, path: "/fixture/github-failure", repoRoot: "/fixture/root" }
    : { id: cloudId, path: cloudId, placement: "cloud" }) as Workspace;
  Object.assign(workspace, { branch: "feature", baseBranch: "main", prNumber: 1, prState: "ready" });
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => act(async () => root.render(createElement(PrStatusIsland, {
    workspace,
    active: true,
    localDesktop: placement === "Local",
    presentation: "git-status",
  })));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await render();
    expect(container.querySelector('[data-review-git-status="loading"]')).not.toBeNull();
    expect(container.querySelector('[data-review-git-status-skeleton]')).not.toBeNull();

    await act(async () => {
      rejectPr(new Error("GitHub unavailable"));
      await failedPr.catch(() => undefined);
    });
    expect(container.querySelector('[data-review-git-status="unavailable"]')).not.toBeNull();
    expect(container.querySelector("[data-review-git-status]")?.getAttribute("aria-busy")).toBeNull();
    expect(container.querySelector('[data-review-git-status-skeleton]')).toBeNull();
    expect(container.textContent).toContain("Status unavailable");
    expect(container.textContent).not.toContain("Branch is up to date");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(PR_STATUS_FULL_POLL_MS);
    });
    expect(calls.getPr).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-review-git-status="merge-conflicts"]')).not.toBeNull();
    expect(container.textContent).toContain("Conflicts with the base branch");
    expect(container.querySelector('[data-review-git-status="unavailable"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    hasFocus.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("does not report up to date for an unknown PR until a retry resolves its conflicts", async () => {
  vi.useFakeTimers();
  const unknownPr = {
    number: 1,
    state: "ready",
    mergeableState: "unknown",
    isMergeable: null,
    headSha: "c".repeat(40),
    headBranch: "feature",
    baseBranch: "main",
  } as unknown as Awaited<ReturnType<typeof calls.getPr>>;
  const conflictPr = { ...unknownPr, mergeableState: "dirty", isMergeable: false };
  calls.getPr.mockReset().mockResolvedValueOnce(unknownPr).mockResolvedValue(conflictPr);
  calls.gitStatus.mockReset().mockResolvedValue({ ahead: 0, behind: 0, conflicted: [] });

  const workspace = {
    id: "review-unknown-conflict-local",
    path: "/fixture/unknown-conflict",
    repoRoot: "/fixture/root",
    branch: "feature",
    baseBranch: "main",
    prNumber: 1,
    prState: "ready",
  } as Workspace;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => act(async () => root.render(createElement(PrStatusIsland, {
    workspace,
    active: true,
    localDesktop: true,
    presentation: "git-status",
  })));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await render();
    expect(container.querySelector('[data-review-git-status="loading"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Branch is up to date");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(calls.getPr).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-review-git-status="merge-conflicts"]')).not.toBeNull();
    expect(container.textContent).toContain("Conflicts with the base branch");
    expect(container.textContent).not.toContain("Branch is up to date");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each([
  { placement: "Local", prState: "merged" },
  { placement: "Local", prState: "closed" },
  { placement: "organization-local", prState: "merged" },
  { placement: "organization-local", prState: "closed" },
  { placement: "Cloud", prState: "merged" },
  { placement: "Cloud", prState: "closed" },
] as const)("shows clean Git status for a terminal $placement $prState PR", async ({ placement, prState }) => {
  const placementIndex = placement === "Local" ? 0 : placement === "organization-local" ? 1 : 2;
  const stateIndex = prState === "merged" ? 0 : 1;
  const idNumber = 301 + stateIndex * 3 + placementIndex;
  const workspaceUuid = `00000000-0000-4000-8000-${String(idNumber).padStart(12, "0")}`;
  const organizationId = `00000000-0000-4000-8000-${String(idNumber + 10).padStart(12, "0")}`;
  const cloudId = cloudWorkspaceKey({ organizationId, workspaceId: workspaceUuid });
  const workspace = (placement === "Cloud"
    ? { id: cloudId, path: cloudId, placement: "cloud" }
    : {
        id: `terminal-${placement}-${prState}`,
        path: `/fixture/terminal-${placement}-${prState}`,
        repoRoot: "/fixture/root",
        ...(placement === "organization-local" ? { organizationId, placement: "local" } : {}),
      }) as Workspace;
  Object.assign(workspace, { branch: "feature", baseBranch: "main", prNumber: 9, prState });
  const terminalPr = {
    number: 9,
    state: prState,
    mergeableState: "unknown",
    isMergeable: null,
    headSha: "e".repeat(40),
    headBranch: "feature",
    baseBranch: "main",
  } as unknown as Awaited<ReturnType<typeof calls.getPr>>;
  calls.getPr.mockReset().mockResolvedValue(terminalPr);
  calls.gitStatus.mockReset().mockResolvedValue({ ahead: 0, behind: 0, conflicted: [] });
  calls.merged = false;
  calls.archiveOnMerge = false;

  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => act(async () => root.render(createElement(PrStatusIsland, {
    workspace,
    active: true,
    localDesktop: placement !== "Cloud",
    presentation: "git-status",
  })));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await render();
    await act(async () => { await Promise.resolve(); });
    expect(calls.getPr).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-review-git-status="up-to-date"]')).not.toBeNull();
    expect(container.textContent).toContain("Branch is up to date");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
