import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";

const mocks = vi.hoisted(() => ({
  selected: [] as Array<{ label: string; onSelect?: () => void }>,
}));
vi.mock("../../state/local-link-actions", () => ({ copyLocalLink: vi.fn(), useCanCopyLocalLink: () => false }));
vi.mock("../../state/cloud-workspace-link-actions", () => ({ copyCloudWorkspaceLink: vi.fn(), useCanCopyCloudWorkspaceLink: () => false }));
vi.mock("../../state/pending-workspaces", () => ({ useWorkspaceArchiving: () => false }));
vi.mock("../../state/use-projects", () => ({ notifyWorkspacesChanged: vi.fn() }));
vi.mock("../../shared/ui/primitives/context-menu", () => {
  const pass = ({ children }: { children: ReactNode }) => children;
  return {
    ContextMenu: pass, ContextMenuContent: pass, ContextMenuTrigger: pass, ContextMenuSub: pass,
    ContextMenuSubContent: () => null, ContextMenuSubTrigger: pass,
    ContextMenuSeparator: () => createElement("hr"),
    ContextMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => {
      let label = renderToStaticMarkup(createElement("span", null, children)), previous;
      do { previous = label; label = label.replace(/<[^>]*>/g, ""); } while (label !== previous);
      mocks.selected.push({ label, onSelect });
      return createElement("div", { role: "menuitem" }, children);
    },
  };
});

import { WorkspaceContextMenu } from "../../shared/ui/workspace-context-menu";

const workspace = {
  id: "ws-local", path: "/fixture/.zeros/a", repoRoot: "/fixture", repoSlug: "fixture", status: "in-progress",
  placement: "local", organizationId: null, branch: "zeros/a", baseBranch: "main",
} as unknown as Workspace;

const labels = (props: { onOpenRepositorySettings?: () => void }) => {
  mocks.selected = [];
  renderToStaticMarkup(createElement(WorkspaceContextMenu, { workspace, ...props, children: createElement("span", null, "Row") }));
  return mocks.selected;
};

describe("Repository settings in the workspace menu", () => {
  it("sits below Copy link for callers that pass it, and opens the settings", () => {
    expect(labels({}).map((item) => item.label)).not.toContain("Repository settings");
    const open = vi.fn();
    const items = labels({ onOpenRepositorySettings: open });
    const names = items.map((item) => item.label);
    expect(names).toContain("Repository settings");
    const copy = names.findIndex((name) => /^Copy/.test(name));
    if (copy >= 0) expect(names.indexOf("Repository settings")).toBeGreaterThan(copy);
    items.find((item) => item.label === "Repository settings")!.onSelect!();
    expect(open).toHaveBeenCalledOnce();
  });

  it("is wired from the sidebar row to the repository's settings page, never for a folder", () => {
    const source = readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer/shell/sidebar-workspace-row.tsx"), "utf8");
    expect(source).toMatch(/onOpenRepositorySettings=\{project && !localFolder/);
    expect(source).toMatch(/type: "OPEN_REPO_PAGE", projectId: project\.id, view: DEFAULT_REPO_SETTINGS_VIEW/);
  });
});
