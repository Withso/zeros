// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../../../platform/git";
import { PrStatusIsland } from "../pr-status-island";

const calls = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  autoMerge: vi.fn(),
  head: "a",
}));
vi.mock("../../../platform/git", async importOriginal => ({
  ...await importOriginal<typeof import("../../../platform/git")>(),
  ghPrGet: vi.fn(async () => ({
    number: 1, url: "https://github.com/example/project/pull/1", state: "ready", mergeableState: "blocked", isMergeable: true,
    headSha: calls.head.repeat(40), baseSha: "b".repeat(40), headBranch: "feature", baseBranch: "main",
    allowedMergeMethods: ["squash", "merge"], canMerge: true, canEnableAutoMerge: true, autoMerge: null,
  })),
  ghPrChecks: vi.fn(async () => ({ total: 1, passed: 0, failed: 0, pending: 1,
    checks: [{ name: "test", status: "in_progress", conclusion: null, required: true }] })),
  ghPrAutoMerge: calls.autoMerge,
}));
vi.mock("../../../platform/merge-preferences", () => ({ autoMergeWhenReady: { use: () => true } }));
vi.mock("../../../platform/cloud-github-pr", async importOriginal => ({
  ...await importOriginal<typeof import("../../../platform/cloud-github-pr")>(),
  githubAutoMergeReachable: () => true,
}));
vi.mock("../../../platform/use-cloud-github-pr", async () => ({
  useCloudGithubPrDocument: () => ({ status: "ready" }),
  useCloudGithubPrScope: (await import("../../../platform/cloud-github-pr-scope")).useCloudGithubPrScope,
}));
vi.mock("../../workbench/tabs/changes-tab", () => ({
  changeCountsForGeneration: vi.fn(async () => ({ uncommitted: 0 })),
  statusForGeneration: vi.fn(async () => ({ ahead: 0, behind: 0, conflicted: [] })),
}));
vi.mock("../../../shared/ui/primitives/elements", async importOriginal => ({
  ...await importOriginal<typeof import("../../../shared/ui/primitives/elements")>(),
  toast: { error: calls.error, success: calls.success },
}));
vi.mock("../../../state/use-document-active", () => ({ useDocumentActive: (active: boolean) => active }));
vi.mock("../../../state/archive-actions", () => ({ useArchiveWorkspace: () => vi.fn() }));
vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));
vi.mock("../../../features/settings/use-settings", () => ({ useResolvedSettings: () => ({ resolved: { effective: { git: {} } } }) }));
vi.mock("../use-open-review-tab", () => ({ useShowReviewTab: () => vi.fn() }));
vi.mock("../use-send-to-active-chat", () => ({ useSendToActiveChat: () => vi.fn() }));
vi.mock("../use-agent-working", () => ({ useWorkspaceAgentWorking: () => false }));

beforeEach(() => {
  calls.error.mockClear();
  calls.success.mockClear();
  calls.autoMerge.mockReset();
});

let serial = 0;
function workspaceFor(placement: "Local" | "Cloud"): Workspace {
  const n = String(++serial).padStart(12, "0");
  const id = placement === "Local" ? `auto-merge-${n}`
    : cloudWorkspaceKey({ organizationId: "00000000-0000-4000-8000-000000000300", workspaceId: `00000000-0000-4000-8000-${n}` });
  return { id, path: placement === "Local" ? `/fixture/${id}` : id, repoRoot: "/fixture/root", branch: "feature", baseBranch: "main",
    prNumber: 1, prState: "ready" } as Workspace;
}
async function mount(workspace: Workspace, local: boolean) {
  const container = document.createElement("div");
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(async () => root.render(createElement(PrStatusIsland, { workspace, active: true, localDesktop: local })));
  const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent === label);
  return { container, button, unmount: () => act(async () => root.unmount()) };
}

it.each(["Local", "Cloud"] as const)("arms auto-merge with the default method and shows it armed with Cancel (%s)", async placement => {
  calls.autoMerge.mockResolvedValue({ autoMerge: { method: "squash", enabledAt: 1 } });
  const workspace = workspaceFor(placement);
  const view = await mount(workspace, placement === "Local");
  try {
    expect(view.container.textContent).toContain("1 check pending");
    await act(async () => view.button("Merge when ready")!.click());
    expect(calls.autoMerge).toHaveBeenCalledWith({ workspaceId: workspace.id, prNumber: 1, enable: true, method: "squash",
      revision: { headSha: "a".repeat(40), baseSha: "b".repeat(40) } });
    expect(view.container.textContent).toContain("Auto-merge on");
    expect(view.button("Cancel")).toBeDefined();
  } finally {
    await view.unmount();
    vi.unstubAllGlobals();
  }
});

it.each(["Local", "Cloud"] as const)("says why GitHub refused and falls back to the normal flow (%s)", async placement => {
  calls.head = placement === "Local" ? "c" : "d";
  calls.autoMerge.mockRejectedValue(new Error("Auto-merge is turned off for this repository."));
  const view = await mount(workspaceFor(placement), placement === "Local");
  try {
    await act(async () => view.button("Merge when ready")!.click());
    expect(calls.error).toHaveBeenCalledWith("Couldn't turn on auto-merge",
      { description: expect.stringContaining("Auto-merge is turned off for this repository.") });
    expect(view.button("Merge when ready")).toBeUndefined();
    expect(view.container.textContent).toContain("1 check pending");
  } finally {
    calls.head = "a";
    await view.unmount();
    vi.unstubAllGlobals();
  }
});
