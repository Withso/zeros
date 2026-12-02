import { describe, expect, it } from "vitest";
import type { Workspace } from "../../platform/git";
import type { Project } from "../../state/projects-store";
import { buildSidebarWorkspaceEntries, sidebarDrawnItems, sidebarItemSelectionKey } from "../sidebar-workspace-model";

const project = (slug: string): Project => ({ id: `project-${slug}`, name: slug, repoRoot: `/repos/${slug}`, repoSlug: slug,
  originUrl: null, isGitRepository: true, addedAt: 1 });
const workspace = (slug: string, id: string, createdAt: number): Workspace => ({ id, repoSlug: slug, repoRoot: `/repos/${slug}`,
  branch: `zeros/${id}`, baseBranch: "main", path: `/workspaces/${slug}/${id}`, status: "in-progress", createdAt,
  archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null } as Workspace);

const projects = [project("alpha"), project("beta")];
const workspaces = [workspace("alpha", "a1", 30), workspace("alpha", "a2", 20), workspace("alpha", "a3", 10), workspace("beta", "b1", 5)];
const sections = [{ id: null, entries: buildSidebarWorkspaceEntries({ filter: "grouped", projects, workspaces, pending: [] }) }];
const ids = (items: ReturnType<typeof sidebarDrawnItems>) => items.flatMap(item => item.kind === "workspace" ? [item.workspace.id] : []);

describe("rows ⌘1–9 counts", () => {
  it("lists every row when nothing is collapsed", () => {
    expect(ids(sidebarDrawnItems(sections, { collapsedSections: [], collapsedGroups: [], collapsedRepositories: new Set(), activeSelectionKey: null })))
      .toEqual(["a1", "a2", "a3", "b1"]);
  });

  it("skips rows hidden in a collapsed repository, keeping its open workspace", () => {
    const collapsed = { collapsedSections: [], collapsedGroups: [], collapsedRepositories: new Set(["project-alpha"]) };
    expect(ids(sidebarDrawnItems(sections, { ...collapsed, activeSelectionKey: null }))).toEqual(["b1"]);
    const active = sidebarItemSelectionKey({ kind: "workspace", workspace: workspaces[1], project: projects[0] } as never);
    expect(ids(sidebarDrawnItems(sections, { ...collapsed, activeSelectionKey: active }))).toEqual(["a2", "b1"]);
  });

  it("skips a collapsed section except its open workspace", () => {
    expect(ids(sidebarDrawnItems(sections, { collapsedSections: ["mine"], collapsedGroups: [], collapsedRepositories: new Set(), activeSelectionKey: null })))
      .toEqual([]);
  });
});
