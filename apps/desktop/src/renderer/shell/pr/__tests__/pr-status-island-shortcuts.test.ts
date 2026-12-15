// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";
import { useWorkspaceStore } from "../../../state/store";
import { requestGitShortcut, resetGitShortcutsForTests } from "../git-shortcuts";
import { PrStatusIsland } from "../pr-status-island";
import { AGENT_WORKING_REASON } from "../use-agent-working";

const calls = vi.hoisted(() => ({
  push: vi.fn(async () => ({ remoteRef: "origin/feature", ahead: 0, behind: 0 })),
  merge: vi.fn(async () => ({ sha: "c".repeat(40) })),
  error: vi.fn(),
  success: vi.fn(),
  agentWorking: false,
  status: { ahead: 0, behind: 0, conflicted: [] as string[] },
}));
vi.mock("../../../platform/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/git")>()),
  gitPush: calls.push,
  ghPrMergeDefault: calls.merge,
  ghPrGet: vi.fn(async () => ({
    number: 1,
    state: "ready",
    mergeableState: "clean",
    isMergeable: true,
    canMerge: true,
    headSha: "f".repeat(40),
    headBranch: "feature",
    baseBranch: "main",
  })),
  ghPrChecks: vi.fn(async () => ({ pending: 0, failed: 0, total: 1, checks: [] })),
  ghPrSync: vi.fn(async () => false),
}));
vi.mock("../../workbench/tabs/changes-tab", () => ({
  changeCountsForGeneration: vi.fn(async () => ({ uncommitted: 0 })),
  statusForGeneration: vi.fn(async () => calls.status),
}));
vi.mock("../../../shared/ui/primitives/elements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../shared/ui/primitives/elements")>()),
  toast: { error: calls.error, success: calls.success, warning: vi.fn() },
}));
vi.mock("../../../state/use-document-active", () => ({ useDocumentActive: (active: boolean) => active }));
vi.mock("../../../state/archive-actions", () => ({ useArchiveWorkspace: () => vi.fn() }));
vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));
vi.mock("../../../features/settings/use-settings", () => ({ useResolvedSettings: () => ({ resolved: null }) }));
vi.mock("../use-open-review-tab", () => ({ useShowReviewTab: () => vi.fn() }));
vi.mock("../use-send-to-active-chat", () => ({ useSendToActiveChat: () => vi.fn() }));
vi.mock("../use-agent-working", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../use-agent-working")>()),
  useWorkspaceAgentWorking: () => calls.agentWorking,
}));

let n = 0;
const roots: Array<ReturnType<typeof createRoot>> = [];

async function renderIsland(): Promise<Workspace> {
  n += 1;
  const workspace = {
    id: `island-shortcut-${n}`,
    path: `/fixture/island-${n}`,
    repoRoot: "/fixture/root",
    branch: "feature",
    baseBranch: "main",
    prNumber: 1,
    prState: "ready",
  } as Workspace;
  useWorkspaceStore.setState({ activeChatId: null, newAgentFolder: workspace.path });
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  await act(async () => root.render(createElement(PrStatusIsland, { workspace, active: true, localDesktop: true })));
  return workspace;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetGitShortcutsForTests();
  calls.push.mockClear();
  calls.merge.mockClear();
  calls.error.mockClear();
  calls.agentWorking = false;
  calls.status = { ahead: 0, behind: 0, conflicted: [] };
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("merges a ready pull request from Shift+Command+M", async () => {
  const workspace = await renderIsland();
  await act(async () => requestGitShortcut("merge"));
  expect(calls.merge).toHaveBeenCalledExactlyOnceWith({ workspaceId: workspace.id, prNumber: 1 }, expect.anything());
});

it("keeps the agent-working gate the Merge button has", async () => {
  calls.agentWorking = true;
  await renderIsland();
  await act(async () => requestGitShortcut("merge"));
  expect(calls.merge).not.toHaveBeenCalled();
  expect(calls.error).toHaveBeenCalledWith("Merge pull request isn't available", { description: AGENT_WORKING_REASON });
});

it("pushes from Commit and push when only commits are waiting", async () => {
  calls.status = { ahead: 2, behind: 0, conflicted: [] };
  const workspace = await renderIsland();
  await act(async () => requestGitShortcut("commit-and-push"));
  expect(calls.push).toHaveBeenCalledExactlyOnceWith({ workspaceId: workspace.id });
});

it("says why Pull is unavailable when the branch is not behind", async () => {
  await renderIsland();
  await act(async () => requestGitShortcut("pull"));
  expect(calls.error).toHaveBeenCalledWith("Pull isn't available", expect.objectContaining({ description: expect.any(String) }));
});
