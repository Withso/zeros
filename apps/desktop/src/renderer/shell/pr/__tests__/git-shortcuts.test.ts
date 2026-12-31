// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  openUrl: vi.fn<(url: string) => Promise<void>>(),
}));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: mocks.toastError } }));
vi.mock("../../../platform/app", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/app")>()),
  shellOpenUrl: mocks.openUrl,
}));

import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { useGitShortcutTarget } from "../../use-git-shortcut-keys";
import { createBranchCatalogCache } from "../../../state/read-caches";
import type { RepoBranchCatalog, Workspace } from "../../../platform/git";
import { useWorkspaceStore } from "../../../state/store";
import { onWorkbenchRevealRequest } from "../../workbench/workbench-visibility-controller";
import {
  GIT_SHORTCUT_REQUEST_MS,
  gitShortcutsFor,
  requestGitShortcut,
  resetGitShortcutsForTests,
  runGitShortcut,
  takeGitShortcut,
} from "../git-shortcuts";

const folder = "/Users/me/zeros/feature";
const origin = "git@github.com:acme/app.git";

function workspace(patch: Partial<Workspace> = {}): Workspace {
  return { id: "ws-1", path: folder, prNumber: null, prUrl: null, ...patch } as Workspace;
}

beforeEach(() => {
  resetGitShortcutsForTests();
  mocks.toastError.mockReset();
  mocks.openUrl.mockReset().mockResolvedValue(undefined);
  useWorkspaceStore.setState({ activeChatId: null, newAgentFolder: folder, activePage: "workspace" });
});
afterEach(() => vi.useRealTimers());

describe("gitShortcutsFor", () => {
  it("offers Create pull request before a PR, and the PR steps after", () => {
    expect([...gitShortcutsFor({ workspace: workspace(), originUrl: origin })].sort()).toEqual(
      ["create-pr", "open-on-github", "show-uncommitted"],
    );
    expect([...gitShortcutsFor({ workspace: workspace({ prNumber: 7, prUrl: "https://github.com/acme/app/pull/7" }), originUrl: origin })].sort()).toEqual(
      ["commit-and-push", "fix-checks", "merge", "open-on-github", "pull", "show-uncommitted"],
    );
  });

  it("offers on another computer what its row has there", () => {
    const path = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const keys = (change: Partial<Workspace>) => [...gitShortcutsFor({ workspace: workspace({ id: path, path, ...change }), originUrl: origin })].sort();
    expect(keys({})).toEqual(["create-pr", "open-on-github", "show-uncommitted"]);
    expect(keys({ prNumber: 7, prUrl: "https://github.com/acme/app/pull/7" })).toEqual(["commit-and-push", "merge", "open-on-github", "pull", "show-uncommitted"]);
  });

  it("offers only Changes on Local main and without a GitHub remote", () => {
    expect([...gitShortcutsFor({ workspace: workspace({ id: "local:/repo" }), originUrl: origin })]).toEqual(["show-uncommitted"]);
    const remote = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    expect([...gitShortcutsFor({ workspace: workspace({ id: remote, path: remote }), originUrl: null })]).toEqual(["show-uncommitted"]);
    expect(gitShortcutsFor({ workspace: workspace(), originUrl: "https://gitlab.com/acme/app.git" }).has("open-on-github")).toBe(false);
    expect(gitShortcutsFor(null).size).toBe(0);
  });
});

describe("requests", () => {
  it("hands a request to the surface that takes its kind, once", () => {
    requestGitShortcut("merge");
    expect(takeGitShortcut(["create-pr"])).toBeNull();
    expect(takeGitShortcut(["merge", "pull"])).toBe("merge");
    expect(takeGitShortcut(["merge"])).toBeNull();
  });

  it("drops a request when its workspace is no longer active", () => {
    requestGitShortcut("merge");
    useWorkspaceStore.setState({ newAgentFolder: "/Users/me/zeros/other" });
    expect(takeGitShortcut(["merge"])).toBeNull();
    useWorkspaceStore.setState({ newAgentFolder: folder });
    expect(takeGitShortcut(["merge"])).toBeNull();
  });

  it("expires an untaken request and says so", () => {
    vi.useFakeTimers();
    requestGitShortcut("pull");
    vi.advanceTimersByTime(GIT_SHORTCUT_REQUEST_MS);
    expect(takeGitShortcut(["pull"])).toBeNull();
    expect(mocks.toastError).toHaveBeenCalledWith("Pull isn't available right now");
  });
});

describe("runGitShortcut", () => {
  it("opens the pull request, or else the repository, on GitHub", () => {
    runGitShortcut("open-on-github", { workspace: workspace({ prNumber: 7, prUrl: "https://github.com/acme/app/pull/7" }), originUrl: origin });
    runGitShortcut("open-on-github", { workspace: workspace(), originUrl: origin });
    expect(mocks.openUrl.mock.calls).toEqual([["https://github.com/acme/app/pull/7"], ["https://github.com/acme/app"]]);
  });

  it("opens Changes and asks its PR row to merge", () => {
    const reveal = vi.fn();
    const stop = onWorkbenchRevealRequest(reveal);
    runGitShortcut("merge", { workspace: workspace({ prNumber: 7 }), originUrl: origin });
    stop();
    const state = useWorkspaceStore.getState();
    const scope = state.workbenchByScope[folder];
    expect(scope?.tabs.find((tab) => tab.id === scope.activeId)?.type).toBe("changes");
    expect(reveal).toHaveBeenCalledOnce();
    expect(takeGitShortcut(["merge"])).toBe("merge");
  });

  it("opens the Review tab's Checks for Fix failing checks", () => {
    runGitShortcut("fix-checks", { workspace: workspace({ prNumber: 7 }), originUrl: origin });
    const scope = useWorkspaceStore.getState().workbenchByScope[folder];
    const active = scope?.tabs.find((tab) => tab.id === scope.activeId);
    expect(active?.type).toBe("review");
    expect(active?.reviewSubtab).toBe("checks");
    expect(takeGitShortcut(["fix-checks"])).toBe("fix-checks");
  });

  it("does nothing for a step that does not apply", () => {
    runGitShortcut("merge", { workspace: workspace(), originUrl: origin });
    expect(takeGitShortcut(["merge"])).toBeNull();
  });
});

it("offers and opens the resolved origin before a pull request exists", async () => {
  const repoRoot = "/repo", originUrl = "git@work:acme/app.git", githubUrl = "https://github.com/acme/app";
  await createBranchCatalogCache.load(JSON.stringify([repoRoot, originUrl]), async () => ({
    remotes: [{ name: "origin", url: originUrl, githubUrl, isGitHub: true }],
  } as RepoBranchCatalog));
  let target: ReturnType<typeof useGitShortcutTarget> = null;
  function Probe() {
    target = useGitShortcutTarget({ workspace: workspace({ repoRoot }), originUrl });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  flushSync(() => root.render(createElement(Probe)));
  flushSync(() => root.unmount());
  expect(gitShortcutsFor(target)).toContain("open-on-github");
  runGitShortcut("open-on-github", target);
  expect(mocks.openUrl).toHaveBeenCalledWith(githubUrl);
});
