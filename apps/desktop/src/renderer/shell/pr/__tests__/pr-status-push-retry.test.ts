// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../../../platform/git";
import { PrStatusIsland } from "../pr-status-island";

const calls = vi.hoisted(() => ({ push: vi.fn(), error: vi.fn(), archive: vi.fn(), archiveOnMerge: false, merged: false }));
vi.mock("../../../platform/git", async importOriginal => ({
  ...await importOriginal<typeof import("../../../platform/git")>(),
  gitPush: calls.push,
  ghPrGet: vi.fn(async () => ({ number: 1, state: calls.merged ? "merged" : "ready", headSha: "f".repeat(40), headBranch: "feature", baseBranch: "main" })),
  ghPrChecks: vi.fn(async () => null),
}));
vi.mock("../../../platform/use-cloud-github-pr", async () => ({
  useCloudGithubPrDocument: () => ({ status: "ready" }),
  useCloudGithubPrScope: (await import("../../../platform/cloud-github-pr-scope")).useCloudGithubPrScope,
}));
vi.mock("../../workbench/tabs/changes-tab", () => ({
  changeCountsForGeneration: vi.fn(async () => ({ uncommitted: 0 })),
  statusForGeneration: vi.fn(async () => ({ ahead: 1, behind: 0, conflicted: [] })),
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
