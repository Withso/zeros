// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";
import type { SummaryGitFacts } from "../summary-git-status-model";

const state = vi.hoisted(() => ({
  error: null as Error | null, persistentError: null as Error | null,
  readError: null as Error | null, connected: true,
  facts: undefined as SummaryGitFacts | undefined, refreshing: false,
  agentWorking: false, acting: null as null | { behavior: string },
  actions: new Map<string, () => void>(),
  status: vi.fn(), push: vi.fn(), pull: vi.fn(), send: vi.fn(), toast: vi.fn(), openSettings: vi.fn(),
}));
afterEach(() => {
  state.error = state.persistentError = state.readError = null;
  state.connected = true;
  state.facts = undefined;
  state.refreshing = false;
  state.agentWorking = false;
  state.acting = null;
  state.actions.clear();
  vi.clearAllMocks();
});

vi.mock("../../../platform/runtime", () => ({ useNativeRuntime: () => ({ ready: true }), isElectron: () => false }));
vi.mock("../../../features/settings/use-open-github-settings", () => ({ useOpenGithubSettings: () => state.openSettings }));
vi.mock("../../../platform/git", () => ({
  gitPush: state.push, gitStatus: state.status, gitPull: state.pull,
  ghPrMarkReady: vi.fn(), gitErrorDescription: (error: Error) => error.message,
  isGitErrorShape: (error: { code?: string }) => typeof error.code === "string",
}));
vi.mock("../../../shared/ui/primitives", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../shared/ui/primitives")>();
  return { ...actual, Button: ({ onClick, ...props }: React.ComponentProps<typeof actual.Button>) => {
    if (props["aria-label"] && onClick) state.actions.set(props["aria-label"], () => onClick({} as React.MouseEvent<HTMLButtonElement>));
    return React.createElement(actual.Button, props);
  } };
});
vi.mock("../../../shared/ui/primitives/elements", async importOriginal => ({
  ...await importOriginal<typeof import("../../../shared/ui/primitives/elements")>(),
  toast: { error: state.toast },
}));
vi.mock("../../use-git-refresh-key", () => ({ triggerGitRefresh: vi.fn() }));
vi.mock("../../../features/settings/use-git-remote", () => ({ useGitRemote: () => "origin" }));
vi.mock("../../../state/use-projects", () => ({ notifyWorkspacesChanged: vi.fn() }));
vi.mock("../../pr/use-agent-working", () => ({
  useWorkspaceAgentWorking: () => state.agentWorking,
  AGENT_WORKING_REASON: "Agent is working",
}));
vi.mock("../../pr/use-send-to-active-chat", () => ({ useSendToActiveChat: () => state.send }));
vi.mock("../../pr/use-open-review-tab", () => ({ useShowReviewTab: () => vi.fn() }));
vi.mock("../../pr/workspace-git-action-claims", () => ({
  useWorkspaceGitActionClaim: () => state.acting,
  claimWorkspaceGitAction: () => ({}),
  releaseWorkspaceGitAction: vi.fn(),
}));
vi.mock("../summary-git-status-data", () => ({
  useSummaryGitStatus: () => ({
    git: { data: state.facts, error: state.error, refreshing: state.refreshing },
    pr: { data: null }, error: state.persistentError, readError: state.readError,
    connected: state.connected, refresh: vi.fn(),
  }),
  invalidateSummaryGit: vi.fn(),
}));
vi.mock("../../pr/create-pr-button", () => ({
  CreatePrButton: ({ disabled }: { disabled: boolean }) => React.createElement("button", { disabled, "aria-label": "Create PR" }, "Create PR"),
}));

import { SummaryGitStatus } from "../summary-git-status";

it.each([false, true])("guards direct push Retry when the workspace changes: %s", async switched => {
  const workspace = { id: "local", path: "/local/worktree", repoRoot: "/local/repo",
    branch: "feature", baseBranch: "trunk", prNumber: null } as Workspace;
  state.facts = { all: 1, uncommitted: 0, conflicted: 0, operation: null, ahead: 1, behind: 0,
    upstream: "origin/feature", branch: "feature" };
  const message = "Couldn't check the repository. Try again.";
  state.push.mockReset().mockRejectedValueOnce(Object.assign(new Error(message), { code: "FIRST_PUSH_PROBE_UNAVAILABLE" }))
    .mockResolvedValue({ remoteRef: "origin/feature", ahead: 0, behind: 0 });
  const root = createRoot(document.createElement("div"));
  const render = (current: Workspace) => act(async () => root.render(React.createElement(SummaryGitStatus, {
    workspace: current, originUrl: null, active: true, onNavigate: vi.fn(),
  })));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await render(workspace);
    await act(async () => state.actions.get("Push")!());
    expect(state.toast).toHaveBeenCalledExactlyOnceWith(message, { action: { label: "Retry", onClick: expect.any(Function) } });
    const retry = state.toast.mock.calls[0]![1].action.onClick;
    if (switched) await render({ ...workspace, id: "other", path: "/other/worktree" });
    await act(async () => retry());
    expect(state.push.mock.calls).toEqual(Array.from({ length: switched ? 1 : 2 }, () => [{ workspaceId: workspace.id }]));
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each(["Push", "Commit and push"])("keeps the %s summary action from pushing a branch to an empty remote", async label => {
  const workspace = { id: "local", path: "/local/worktree", repoRoot: "/local/repo",
    branch: "feature", baseBranch: "trunk", prNumber: null } as Workspace;
  state.facts = { all: 2, uncommitted: 1, conflicted: 0, operation: null, ahead: 1, behind: 0,
    upstream: "origin/feature", branch: "feature" };
  const refusal = new Error("Push the first commit to trunk first");
  state.status.mockResolvedValue({ firstPush: { branch: "trunk", committed: true } });
  state.push.mockRejectedValue(refusal);
  renderToStaticMarkup(React.createElement(SummaryGitStatus, { workspace, originUrl: null, active: true, onNavigate: vi.fn() }));
  state.actions.get(label)!();
  await vi.waitFor(() => expect(state.toast).toHaveBeenCalledWith(expect.any(String), { description: refusal.message }));
  expect(state.send).not.toHaveBeenCalled();
  expect(state.push).toHaveBeenCalledTimes(label === "Push" ? 1 : 0);
});

it.each([
  ["Local", { code: "NOT_AUTHENTICATED", message: "git push failed", remediation: "GitHub refused this operation." }],
  ["cloud", { code: "GIT_COMMAND_FAILED", detail: "auth_rejected", message: "GitHub refused this operation." }],
])("offers Open GitHub settings when a %s push fails on GitHub sign-in", async (_placement, failure) => {
  const workspace = { id: "local", path: "/local/worktree", repoRoot: "/local/repo",
    branch: "feature", baseBranch: "trunk", prNumber: null } as Workspace;
  state.facts = { all: 0, uncommitted: 0, conflicted: 0, operation: null, ahead: 1, behind: 0,
    upstream: "origin/feature", branch: "feature" };
  state.toast.mockReset();
  state.status.mockResolvedValue({ firstPush: null });
  state.push.mockReset().mockRejectedValue(Object.assign(new Error(failure.message), failure));
  renderToStaticMarkup(React.createElement(SummaryGitStatus, { workspace, originUrl: null, active: true, onNavigate: vi.fn() }));
  state.actions.get("Push")!();
  await vi.waitFor(() => expect(state.toast).toHaveBeenCalledWith("Couldn't push", {
    description: failure.message,
    action: { label: "Open GitHub settings", onClick: state.openSettings },
  }));
});

it("lets the commit-and-push prompt proceed when the destination probe cannot decide", async () => {
  const workspace = { id: "local", path: "/local/worktree", repoRoot: "/local/repo",
    branch: "feature", baseBranch: "trunk", prNumber: null } as Workspace;
  state.facts = { all: 2, uncommitted: 1, conflicted: 0, operation: null, ahead: 1, behind: 0,
    upstream: "origin/feature", branch: "feature" };
  state.status.mockResolvedValue({ firstPush: null, firstPushProbeUnavailable: true });
  renderToStaticMarkup(React.createElement(SummaryGitStatus, { workspace, originUrl: null, active: true, onNavigate: vi.fn() }));
  state.actions.get("Commit and push")!();
  await vi.waitFor(() => expect(state.send).toHaveBeenCalledWith(expect.objectContaining({ autoAction: "commit-and-push" })));
  expect(state.toast).not.toHaveBeenCalled();
});

it("pushes a continued branch directly to its source, and names it in Commit and push", async () => {
  const workspace = { id: "local", path: "/local/worktree", repoRoot: "/local/repo",
    branch: "zeros/w-8", baseBranch: "main", prNumber: null } as Workspace;
  state.facts = { all: 2, uncommitted: 1, conflicted: 0, operation: null, ahead: 1, behind: 0,
    upstream: "origin/topic", branch: "zeros/w-8", publish: { remote: "origin", branch: "topic" } };
  state.status.mockResolvedValue({});
  state.push.mockResolvedValue({ remoteRef: "origin/topic", ahead: 0, behind: 0 });
  renderToStaticMarkup(React.createElement(SummaryGitStatus, { workspace, originUrl: null, active: true, onNavigate: vi.fn() }));
  state.actions.get("Push")!();
  await vi.waitFor(() => expect(state.push).toHaveBeenCalledOnce());
  expect(state.send).not.toHaveBeenCalled();
  state.actions.get("Commit and push")!();
  await vi.waitFor(() => expect(state.send).toHaveBeenCalledOnce());
  expect(state.send.mock.calls[0][0].text).toContain("git push 'origin' 'HEAD:refs/heads/topic'");
});

it("pushes a committed unpublished branch through the ordinary Git action", async () => {
  const workspace = { id: "local", path: "/local/worktree", repoRoot: "/local/repo",
    branch: "feature", baseBranch: "main", prNumber: null } as Workspace;
  state.facts = {
    all: 0, uncommitted: 0, conflicted: 0, operation: null,
    ahead: null, behind: null, upstream: null, branch: "feature",
    base: { ref: "origin/main", ahead: 1, behind: 0 },
    unpublishedBranch: { remote: "origin", branch: "feature" },
  };
  state.push.mockResolvedValue({ remoteRef: "origin/feature", ahead: 0, behind: 0 });
  const html = renderToStaticMarkup(React.createElement(SummaryGitStatus, {
    workspace, originUrl: null, active: true, onNavigate: vi.fn(),
  }));
  expect(html).toContain("1 commit not pushed");
  state.actions.get("Push")!();
  await vi.waitFor(() => expect(state.push).toHaveBeenCalledWith({ workspaceId: "local" }));
  expect(state.push.mock.calls[0]?.[0]).not.toHaveProperty("firstCommitTo");
  expect(state.send).not.toHaveBeenCalled();
});

it("pulls with the branch's Git pull setting instead of forcing a rebase", async () => {
  const workspace = { id: "local", path: "/local/worktree", repoRoot: "/local/repo",
    branch: "feature", baseBranch: "main", prNumber: null } as Workspace;
  state.facts = { all: 0, uncommitted: 0, conflicted: 0, operation: null, ahead: 0, behind: 2,
    upstream: "origin/feature", branch: "feature" };
  state.pull.mockResolvedValue({ applied: 2, conflicts: [] });
  renderToStaticMarkup(React.createElement(SummaryGitStatus, {
    workspace, originUrl: null, active: true, onNavigate: vi.fn(),
  }));
  state.actions.get("Pull")!();
  await vi.waitFor(() => expect(state.pull).toHaveBeenCalledExactlyOnceWith({ workspaceId: "local", autoStash: true }));
});

it("offers Ready for review over a prompt claim while keeping Push locked", () => {
  const workspace = {
    id: "local", path: "/personal/a", repoRoot: "/personal/a", branch: "feature",
    baseBranch: "main", prNumber: 42, prState: "draft",
  } as Workspace;
  state.facts = {
    all: 0, uncommitted: 0, conflicted: 0, operation: null,
    ahead: 1, behind: 0, upstream: "origin/feature", branch: "feature",
  };
  state.agentWorking = true;
  state.acting = { behavior: "prompt" };
  const html = renderToStaticMarkup(React.createElement(SummaryGitStatus, {
    workspace, originUrl: null, active: true, onNavigate: vi.fn(),
  }));
  const ready = html.match(/<button[^>]*aria-label="Ready for review"[^>]*>/)?.[0];
  expect(ready).toBeDefined();
  expect(ready).not.toContain('disabled=""');
  expect(html.match(/<button[^>]*aria-label="Push"[^>]*>/)?.[0]).toContain('disabled=""');
});

it.each(["/personal/worktree", "/organizations/example/worktree"])("only offers GitHub PR creation in %s when a GitHub remote is known", path => {
  const workspace = { id: path, path, repoRoot: path, branch: "feature", baseBranch: "main", prNumber: null } as Workspace;
  const render = (originUrl: string | null) => renderToStaticMarkup(React.createElement(SummaryGitStatus, {
    workspace, originUrl, active: true, onNavigate: vi.fn(),
  }));
  for (const originUrl of [null, "", "https://gitlab.com/example/repo.git"]) {
    expect(render(originUrl)).toContain("Git status");
    expect(render(originUrl)).not.toContain("Create PR");
  }
  expect(render("git@github.com:example/repo.git")).toContain("Create PR");
});

it("does not paint a failed first read, but keeps a persistent failure actionable", () => {
  const workspace = { id: "local", path: "/personal/a", repoRoot: "/personal/a", branch: "feature", baseBranch: "main", prNumber: null } as Workspace;
  const render = () => renderToStaticMarkup(React.createElement(SummaryGitStatus, { workspace, originUrl: null, active: true, onNavigate: vi.fn() }));
  state.error = new Error("temporary Git read failure");
  expect(render()).not.toContain("Git status unavailable");
  expect(render()).not.toContain(">Retry<");
  state.persistentError = state.error;
  expect(render()).toContain("Git status unavailable");
  expect(render()).toContain(">Retry<");
});

it.each(["/personal/worktree", "/organizations/example/worktree"])("keeps mutations guarded through quiet recovery in %s", path => {
  const workspace = { id: path, path, repoRoot: path, branch: "feature", baseBranch: "main", prNumber: null } as Workspace;
  state.facts = { all: 2, uncommitted: 1, conflicted: 0, operation: null, ahead: 1, behind: 0, upstream: "origin/feature", branch: "feature" };
  const render = () => renderToStaticMarkup(React.createElement(SummaryGitStatus, {
    workspace, originUrl: "git@github.com:example/repo.git", active: true, onNavigate: vi.fn(),
  }));
  const expectActions = (disabled: boolean) => {
    const html = render();
    for (const label of ["Create PR", "Commit and push", "Push"]) {
      const button = html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0];
      expect(button).toBeDefined();
      expect(button?.includes('disabled=""')).toBe(disabled);
    }
    expect(html).not.toContain("Git status unavailable");
  };
  // Ordinary revalidation keeps confirmed data usable.
  state.refreshing = true;
  expectActions(false);
  // The retry has cleared git.error, but has not replaced the failed read.
  state.readError = new Error("temporary Git read failure");
  expectActions(true);
  state.readError = null;
  state.refreshing = false;
  expectActions(false);
  state.connected = false;
  expectActions(true);
});
