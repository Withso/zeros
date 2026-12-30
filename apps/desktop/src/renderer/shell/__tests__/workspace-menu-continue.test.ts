// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";

const mocks = vi.hoisted(() => ({
  selected: [] as Array<{ label: string; onSelect?: () => void; disabled?: boolean }>,
  continueOn: vi.fn(),
  stage: vi.fn(),
  toasted: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("../../state/local-link-actions", () => ({ copyLocalLink: vi.fn(), useCanCopyLocalLink: () => false }));
vi.mock("../../state/cloud-workspace-link-actions", () => ({ copyCloudWorkspaceLink: vi.fn(), useCanCopyCloudWorkspaceLink: () => false }));
vi.mock("../../state/pending-workspaces", () => ({ useWorkspaceArchiving: () => false }));
vi.mock("../../state/use-projects", () => ({ notifyWorkspacesChanged: vi.fn() }));
vi.mock("../../shared/ui/primitives/elements", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/ui/primitives/elements")>(),
  toast: { error: mocks.toastError, success: vi.fn(), warning: vi.fn() },
}));
vi.mock("../pr/continue-on-new-branch", () => ({
  continueWorkspaceOnNewBranch: mocks.continueOn,
  stageContinueNote: mocks.stage,
  toastContinued: mocks.toasted,
}));
vi.mock("../../shared/ui/primitives/context-menu", () => {
  const pass = ({ children }: { children: ReactNode }) => children;
  return {
    ContextMenu: pass, ContextMenuContent: pass, ContextMenuTrigger: pass, ContextMenuSub: pass,
    ContextMenuSubContent: () => null, ContextMenuSubTrigger: pass,
    ContextMenuSeparator: () => createElement("hr"),
    ContextMenuItem: ({ children, onSelect, disabled }: { children: ReactNode; onSelect?: () => void; disabled?: boolean }) => {
      let label = renderToStaticMarkup(createElement("span", null, children)), previous;
      do { previous = label; label = label.replace(/<[^>]*>/g, ""); } while (label !== previous);
      mocks.selected.push({ label, onSelect, disabled });
      return createElement("div", { role: "menuitem" }, children);
    },
  };
});

import { WorkspaceContextMenu } from "../../shared/ui/workspace-context-menu";
import { useContinueOnNewBranch } from "../pr/continue-on-new-branch-dialog";

const workspace = {
  id: "ws-local", path: "/fixture/.zeros/a", repoRoot: "/fixture", repoSlug: "fixture", status: "in-progress",
  placement: "local", organizationId: null, branch: "zeros/a", baseBranch: "main", prNumber: 7, prState: "merged",
} as unknown as Workspace;

describe("Continue on new branch in the workspace menu", () => {
  const items = (props: { onContinue?: () => void; continueDisabled?: boolean }) => {
    mocks.selected = [];
    renderToStaticMarkup(createElement(WorkspaceContextMenu, { workspace, ...props, children: createElement("span", null, "Row") }));
    return mocks.selected;
  };

  it("appears only for callers that pass it, and is inert while disabled", () => {
    expect(items({}).map((item) => item.label)).not.toContain("Continue on new branch");
    const onContinue = vi.fn();
    const item = items({ onContinue }).find((entry) => entry.label === "Continue on new branch")!;
    expect(item.disabled).toBe(false);
    item.onSelect!();
    expect(onContinue).toHaveBeenCalledOnce();
    expect(items({ onContinue, continueDisabled: true }).find((entry) => entry.label === "Continue on new branch")!.disabled).toBe(true);
  });

  it("is wired from the sidebar row, inert while an agent works or the cloud machine sleeps", () => {
    const source = readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer/shell/sidebar-workspace-row.tsx"), "utf8");
    expect(source).toMatch(/onContinue=\{canContinue \? continueOnNewBranch\.request : undefined\}/);
    expect(source).toMatch(/continueDisabled=\{ownWorking \|\| modeSwitching \|\| cloudAsleep\}/);
  });
});

describe("useContinueOnNewBranch", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let api: ReturnType<typeof useContinueOnNewBranch>;
  const Probe = ({ target }: { target: Workspace }) => {
    api = useContinueOnNewBranch(target);
    return api.dialog;
  };
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    for (const fn of [mocks.continueOn, mocks.stage, mocks.toasted, mocks.toastError]) fn.mockReset();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("runs at once after a merged PR and stages the note for that PR", async () => {
    mocks.continueOn.mockResolvedValue({ branch: "zeros/a-2", conflicts: [], startCommit: "abc" });
    mocks.stage.mockReturnValue(true);
    await act(async () => root.render(createElement(Probe, { target: workspace })));
    await act(async () => { api.request(); });
    expect(mocks.continueOn).toHaveBeenCalledWith(workspace);
    expect(mocks.stage).toHaveBeenCalledWith(workspace, {
      previousBranch: "zeros/a", branch: "zeros/a-2", baseBranch: "main", mergedPr: 7, startCommit: "abc", conflicts: [],
    });
    expect(mocks.toasted).toHaveBeenCalledWith({ branch: "zeros/a-2", conflicts: [], startCommit: "abc" }, true);
    expect(document.body.textContent).not.toContain("Continue on a new branch?");
  });

  it("asks first when no merged PR is known", async () => {
    vi.useFakeTimers();
    try {
      const open = { ...workspace, prNumber: null, prState: null } as Workspace;
      await act(async () => root.render(createElement(Probe, { target: open })));
      await act(async () => { api.request(); vi.runAllTimers(); });
      expect(mocks.continueOn).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("Continue on a new branch?");
      expect(document.body.textContent).toContain("Commits on zeros/a, pushed or not, stay on that branch.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failure without staging a note", async () => {
    mocks.continueOn.mockRejectedValue(new Error("boom"));
    await act(async () => root.render(createElement(Probe, { target: workspace })));
    await act(async () => { api.request(); });
    expect(mocks.stage).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith("Couldn't continue on a new branch", expect.anything());
  });
});
