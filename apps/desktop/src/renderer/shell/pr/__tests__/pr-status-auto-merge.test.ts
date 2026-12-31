// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../../../platform/git";
import { autoMergeWhenReady } from "../../../platform/merge-preferences";
import { rememberPrIslandLastState } from "../pr-island-last-state";
import { invalidateWorkspacePrRefs } from "../pr-ref-version";
import { PrStatusIsland } from "../pr-status-island";
import { claimWorkspaceGitAction, releaseWorkspaceGitAction, workspaceGitActionClaim } from "../workspace-git-action-claims";

const calls = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  autoMerge: vi.fn(),
  armed: false,
  eligible: true,
  offline: false,
  waitingForReview: false,
  checking: false,
  head: "a",
}));
vi.mock("../../../platform/git", async importOriginal => ({
  ...await importOriginal<typeof import("../../../platform/git")>(),
  ghPrGet: vi.fn(async () => calls.offline ? Promise.reject(new Error("offline")) : ({
    number: 1, url: "https://github.com/example/project/pull/1", state: "ready", mergeableState: calls.checking ? "unknown" : "blocked", isMergeable: true,
    reviewDecision: calls.waitingForReview ? "review_required" : null,
    headSha: calls.head.repeat(40), baseSha: "b".repeat(40), headBranch: "feature", baseBranch: "main",
    allowedMergeMethods: ["squash", "merge"], canMerge: true, canEnableAutoMerge: calls.eligible && !calls.armed, autoMerge: calls.armed ? { method: "squash", enabledAt: 1 } : null,
  })),
  ghPrChecks: vi.fn(async () => calls.waitingForReview ? { total: 0, passed: 0, failed: 0, pending: 0, checks: [] } : ({ total: 1, passed: 0, failed: 0, pending: 1,
    checks: [{ name: "test", status: "in_progress", conclusion: null, required: true }] })),
  ghPrAutoMerge: calls.autoMerge,
}));
const identity = vi.hoisted(() => ({ accountId: "first", listeners: new Set<() => void>() }));
vi.mock("../../../features/auth/auth-store", async importOriginal => ({
  ...await importOriginal<typeof import("../../../features/auth/auth-store")>(),
  getStoredAuthUser: () => ({ accountId: identity.accountId }),
  onStoredIdentityChange: (fn: () => void) => {
    identity.listeners.add(fn);
    return () => identity.listeners.delete(fn);
  },
}));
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
  identity.accountId = "first";
  calls.waitingForReview = calls.checking = false;
  calls.offline = false;
  calls.head = "a";
  calls.armed = false;
  calls.eligible = true;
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
  const render = () => act(async () => root.render(createElement(PrStatusIsland, { workspace: { ...workspace }, active: true, localDesktop: local })));
  await render();
  const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent === label);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    autoMergeWhenReady.set(false);
    vi.unstubAllGlobals();
  });
  return { container, button, refresh: () => {
    invalidateWorkspacePrRefs([workspace.id]);
    return render();
  } };
}

it.each(["Local", "Cloud"] as const)("keeps the eligible review-wait offer during %s revalidation", async placement => {
  calls.waitingForReview = true;
  autoMergeWhenReady.set(true);
  const view = await mount(workspaceFor(placement), placement === "Local");
  expect(view.container.textContent).toContain("Waiting for review");
  expect(view.button("Auto-merge")).toBeDefined();
  calls.checking = true;
  await view.refresh();
  expect(view.container.textContent).toContain("Waiting for review");
  expect(view.button("Auto-merge")).toBeDefined();
  await act(async () => autoMergeWhenReady.set(false));
  expect(view.button("Auto-merge")).toBeUndefined();
  await act(async () => autoMergeWhenReady.set(true));
  calls.eligible = false;
  await view.refresh();
  expect(view.button("Auto-merge")).toBeUndefined();
});

it("drops the armed bar when GitHub reports cancellation while recomputing", async () => {
  calls.armed = true;
  calls.waitingForReview = true;
  const view = await mount(workspaceFor("Local"), true);
  expect(view.container.textContent).toContain("Auto-merge on");
  calls.armed = false;
  calls.checking = true;
  await view.refresh();
  expect(view.container.textContent).not.toContain("Auto-merge on");
});

it("hides Auto-merge before the first opt-in", async () => {
  const view = await mount(workspaceFor("Local"), true);
  expect(view.button("Auto-merge")).toBeUndefined();
});

it.each([false, true])("never restores an offer from disk without current permission (setting %s)", async setting => {
  autoMergeWhenReady.set(setting);
  const workspace = workspaceFor("Local");
  const key = `${workspace.id}#1`;
  rememberPrIslandLastState(key, `${key}@main:sha`, {
    kind: "blocked", label: "Blocked from merging", tone: "neutral",
    actions: [{ kind: "merge-when-ready", behavior: "auto-merge", label: "Auto-merge", variant: "primary" }],
  });
  calls.offline = true;
  const view = await mount(workspace, true);
  expect(view.container.textContent).toContain("Blocked from merging");
  expect(view.button("Auto-merge")).toBeUndefined();
});

it("cancels external auto-merge during a prompt even with the setting off", async () => {
  calls.armed = true;
  autoMergeWhenReady.set(false);
  const workspace = workspaceFor("Local");
  const prompt = claimWorkspaceGitAction(workspace.id, { kind: "commit-and-push", behavior: "prompt" })!;
  onTestFinished(() => releaseWorkspaceGitAction(prompt));
  const view = await mount(workspace, true);
  await act(async () => view.button("Cancel")!.click());
  expect(calls.autoMerge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ enable: false }));
  expect(workspaceGitActionClaim(workspace.id)).toBe(prompt);
});

it("removes Auto-merge immediately when switched off again", async () => {
  autoMergeWhenReady.set(true);
  const view = await mount(workspaceFor("Local"), true);
  expect(view.button("Auto-merge")).toBeDefined();
  await act(async () => autoMergeWhenReady.set(false));
  expect(view.button("Auto-merge")).toBeUndefined();
});

it("keeps an opt-in with its account when switching accounts", async () => {
  autoMergeWhenReady.set(true);
  const view = await mount(workspaceFor("Local"), true);
  const switchTo = (accountId: string) => act(async () => {
    identity.accountId = accountId;
    for (const listener of identity.listeners) listener();
  });
  expect(view.button("Auto-merge")).toBeDefined();
  await switchTo("second");
  expect(view.button("Auto-merge")).toBeUndefined();
  await act(async () => autoMergeWhenReady.set(true));
  expect(view.button("Auto-merge")).toBeDefined();
  await act(async () => autoMergeWhenReady.set(false));
  await switchTo("first");
  expect(view.button("Auto-merge")).toBeDefined();
});

it.each(["Local", "Cloud"] as const)("arms auto-merge with the default method and shows it armed with Cancel (%s)", async placement => {
  calls.autoMerge.mockImplementation(async ({ enable }) => {
    calls.armed = enable;
    return { autoMerge: enable ? { method: "squash", enabledAt: 1 } : null };
  });
  const workspace = workspaceFor(placement);
  autoMergeWhenReady.set(true);
  const view = await mount(workspace, placement === "Local");
  expect(view.container.textContent).toContain("1 check pending");
  await act(async () => view.button("Auto-merge")!.click());
  expect(calls.success).toHaveBeenCalledWith("Auto-merge on for PR #1");
  expect(calls.autoMerge).toHaveBeenCalledWith({ workspaceId: workspace.id, prNumber: 1, enable: true, method: "squash",
    revision: { headSha: "a".repeat(40), baseSha: "b".repeat(40) } });
  expect(view.container.textContent).toContain("Auto-merge on");
  expect(view.button("Cancel")).toBeDefined();
  calls.eligible = false;
  await act(async () => view.button("Cancel")!.click());
  expect(view.button("Cancel")).toBeUndefined();
  expect(view.button("Auto-merge")).toBeUndefined();
});

it.each(["Local", "Cloud"] as const)("says why GitHub refused and falls back to the normal flow (%s)", async placement => {
  calls.head = placement === "Local" ? "c" : "d";
  calls.autoMerge.mockRejectedValue(new Error("Auto-merge is turned off for this repository."));
  autoMergeWhenReady.set(true);
  const view = await mount(workspaceFor(placement), placement === "Local");
  await act(async () => view.button("Auto-merge")!.click());
  expect(calls.error).toHaveBeenCalledWith("Couldn't turn on auto-merge",
    { description: expect.stringContaining("Auto-merge is turned off for this repository.") });
  expect(view.button("Auto-merge")).toBeUndefined();
  expect(view.container.textContent).toContain("1 check pending");
});
