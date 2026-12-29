import { describe, expect, it } from "vitest";
import type { Workspace } from "../../platform/git";
import { SIDEBAR_VIEW_DEFAULTS, type SidebarExtraGrouping } from "../../state/sidebar-list-preferences";
import type { Project } from "../../state/projects-store";
import { sidebarProjectionArgs } from "../sidebar-projection";
import { buildSidebarSections, buildSidebarWorkspaceEntries, sidebarDrawnItems, sidebarItemSelectionKey, sidebarNeighborAfterRemoval, sidebarWorkspaceItems } from "../sidebar-workspace-model";

const project = (slug: string, extra: Partial<Project> = {}): Project => ({ id: `project-${slug}`, name: slug, repoRoot: `/repos/${slug}`, repoSlug: slug,
  originUrl: null, isGitRepository: true, addedAt: 1, ...extra });
const workspace = (slug: string, id: string, createdAt: number, extra: Partial<Workspace> = {}): Workspace => ({ id, repoSlug: slug, repoRoot: `/repos/${slug}`,
  branch: `zeros/${id}`, baseBranch: "main", path: `/workspaces/${slug}/${id}`, status: "in-progress", createdAt,
  archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null, ...extra } as Workspace);

const projects = [project("alpha"), project("beta"), project("empty"), project("notes", { isGitRepository: false })];
const rows = [workspace("alpha", "a1", 40), workspace("alpha", "a2", 30), workspace("beta", "b1", 20), workspace("beta", "b2", 10)];
const GROUPINGS = [null, "repository", "status", "placement", "owner", "recency", "pr"] as const;

/** The arguments the sidebar builds its list from, for one choice in the Group menu. */
function listArgs(grouping: (typeof GROUPINGS)[number], extra: { workspaces?: Workspace[]; hiddenGroups?: string[]; thenBy?: SidebarExtraGrouping | "repository" } = {}) {
  const view = { ...SIDEBAR_VIEW_DEFAULTS, thenBy: extra.thenBy ?? null, hiddenGroups: grouping && extra.hiddenGroups ? { [grouping]: extra.hiddenGroups } : {} };
  return {
    filter: grouping === "repository" ? "grouped" as const : grouping === "status" ? "status" as const : "ungrouped" as const,
    projects, workspaces: extra.workspaces ?? rows, pending: [],
    ...sidebarProjectionArgs({ view, sort: "created", groupingId: grouping, projects, unifiedPlacements: false,
      signalOf: () => ({}) as never, activeAt: () => undefined, ownerOf: () => "mine", islandOf: () => null, keepWorkspaceId: null }),
  };
}
const build = (args: ReturnType<typeof listArgs> & { repositoryIds?: string[]; expandedWorkspaceIds?: Set<string> }, pinned: string[], sharing = false) =>
  buildSidebarSections({ ...args, sharing, sectionOf: row => pinned.includes(row.id) ? "pinned" : "mine" });
const ids = (entries: ReturnType<typeof buildSidebarWorkspaceEntries>) => sidebarWorkspaceItems(entries).map(item => item.kind === "workspace" ? item.workspace.id : item.key);
const listed = (sections: ReturnType<typeof build>) => Object.fromEntries(sections.map(section => [section.label, ids(section.entries)]));

describe("the Pinned section for an owner that doesn't share", () => {
  it.each(GROUPINGS)("leaves the list as it was while nothing is pinned (grouped by %s)", grouping => {
    const args = listArgs(grouping);
    expect(build(args, [])).toEqual([{ id: null, label: "My workspaces", entries: buildSidebarWorkspaceEntries(args) }]);
    // A pin on a workspace that is gone, or belongs to another owner, draws nothing.
    expect(build(args, ["ws_gone"])).toEqual(build(args, []));
  });

  it.each(GROUPINGS)("lists a pinned workspace first and once, grouped by %s", grouping => {
    const sections = build(listArgs(grouping), ["b2"]);
    expect(sections.map(section => section.id)).toEqual(["pinned", null]);
    expect(listed(sections)).toEqual({ Pinned: ["b2"], "My workspaces": ["a1", "a2", "b1"] });
    const keys = sections.flatMap(section => section.entries.map(entry => entry.key));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("keeps the same headers inside Pinned, and every repository, folder and stored collapse in My workspaces", () => {
    const [pinned, mine] = build(listArgs("repository"), ["b1", "b2"]);
    expect(pinned!.entries.map(entry => entry.key)).toEqual(["pinned:project:project-beta"]);
    expect(mine!.entries.map(entry => entry.key)).toEqual(buildSidebarWorkspaceEntries(listArgs("repository")).map(entry => entry.key));
    const [status, rest] = build(listArgs("status"), ["b1"]);
    expect(status!.entries).toMatchObject([{ key: "pinned:group:idle", kind: "group", label: "Idle" }]);
    expect(rest!.entries.map(entry => entry.key)).toEqual(["group:idle", "project:project-notes"]);
    expect(build(listArgs(null), ["b1"])[0]!.entries.map(entry => entry.kind)).toEqual(["row"]);
  });

  it("shows a pin from a group the Group menu hides, and not one the repository filter leaves out", () => {
    const hidden = build(listArgs("repository", { hiddenGroups: ["project-beta"] }), ["b1"]);
    expect(listed(hidden)).toEqual({ Pinned: ["b1"], "My workspaces": ["a1", "a2"] });
    expect(listed(build({ ...listArgs("repository"), repositoryIds: ["project-alpha"] }, ["b1"]))).toEqual({ "My workspaces": ["a1", "a2"] });
    // The View filters drop rows before they get here.
    expect(listed(build(listArgs("status", { workspaces: [] }), ["b1"]))).toEqual({ "My workspaces": [] });
  });
});

describe("Pinned and child workspaces", () => {
  const family = [workspace("alpha", "parent", 40), workspace("alpha", "child", 30, { parentWorkspaceId: "parent" }), workspace("alpha", "grandchild", 20, { parentWorkspaceId: "child" }), workspace("alpha", "other", 10)];
  const all = new Set(family.map(row => row.id));
  const of = (pinned: string[], expandedWorkspaceIds = all, grouping: (typeof GROUPINGS)[number] = "repository") =>
    listed(build({ ...listArgs(grouping, { workspaces: family }), expandedWorkspaceIds }, pinned));

  it("moves a parent with the children listed under it, which stay folded until it is opened", () => {
    for (const grouping of [null, "repository", "status"] as const) {
      expect(of(["parent"], all, grouping)).toEqual({ Pinned: ["parent", "child", "grandchild"], "My workspaces": ["other"] });
      expect(of(["parent"], new Set(), grouping)).toEqual({ Pinned: ["parent"], "My workspaces": ["other"] });
    }
  });

  it("gives a pinned child a row of its own, and its parent stays where it was", () => {
    expect(of(["grandchild"], new Set())).toEqual({ Pinned: ["grandchild"], "My workspaces": ["parent", "other"] });
    expect(of(["child"])).toEqual({ Pinned: ["child", "grandchild"], "My workspaces": ["parent", "other"] });
  });

  it("never folds a pinned child away under a pinned parent", () => {
    expect(of(["parent", "child"], new Set())).toEqual({ Pinned: ["parent", "child"], "My workspaces": ["other"] });
  });

  it("leaves a child that the grouping lists apart from its parent where it is", () => {
    const pulled = family.map(row => row.id === "child" ? { ...row, prNumber: 7, prState: "ready" as const } : row);
    expect(listed(build({ ...listArgs("pr", { workspaces: pulled }), expandedWorkspaceIds: all }, ["parent"])))
      .toEqual({ Pinned: ["parent"], "My workspaces": ["child", "grandchild", "other"] });
  });

  it("survives two workspaces that each name the other as parent", () => {
    const loop = [workspace("alpha", "x", 2, { parentWorkspaceId: "y" }), workspace("alpha", "y", 1, { parentWorkspaceId: "x" }), workspace("alpha", "z", 3)];
    expect(listed(build({ ...listArgs(null, { workspaces: loop }), expandedWorkspaceIds: all }, ["z"])).Pinned).toEqual(["z"]);
  });

  it("keeps a teammate's workspace that nobody here follows on Home, even under a pinned parent", () => {
    const sections = buildSidebarSections({ ...listArgs("repository", { workspaces: family }), expandedWorkspaceIds: all, sharing: true,
      sectionOf: row => row.id === "parent" ? "pinned" : row.id === "child" ? null : "mine" });
    expect(listed(sections)).toEqual({ Pinned: ["parent"], "My workspaces": ["grandchild", "other"] });
  });
});

describe("moving through a list with pins", () => {
  const drawn = (state: Partial<Parameters<typeof sidebarDrawnItems>[1]>) =>
    sidebarDrawnItems(build(listArgs("repository"), ["b1"]), { collapsedSections: [], collapsedGroups: [], collapsedRepositories: new Set(), activeSelectionKey: null, ...state })
      .flatMap(item => item.kind === "workspace" ? [item.workspace.id] : []);

  it("numbers Pinned first, and folds its repositories apart from My workspaces", () => {
    expect(drawn({})).toEqual(["b1", "a1", "a2", "b2"]);
    expect(drawn({ collapsedRepositories: new Set(["project-beta"]) })).toEqual(["b1", "a1", "a2"]);
    expect(drawn({ collapsedRepositories: new Set(["pinned:project-beta"]) })).toEqual(["a1", "a2", "b2"]);
    expect(drawn({ collapsedSections: ["pinned"] })).toEqual(["a1", "a2", "b2"]);
    const open = sidebarItemSelectionKey({ kind: "workspace", workspace: rows[2], project: projects[1] } as never);
    expect(drawn({ collapsedSections: ["pinned"], activeSelectionKey: open })).toEqual(["b1", "a1", "a2", "b2"]);
  });

  it("goes from a removed row to the one above it on screen, across the section line", () => {
    const entries = build(listArgs("repository"), ["b1"]).flatMap(section => section.entries);
    const next = (id: string) => { const item = sidebarNeighborAfterRemoval(entries, rows.find(row => row.id === id)!, {}); return item?.kind === "workspace" ? item.workspace.id : null; };
    expect([next("a1"), next("b1"), next("b2")]).toEqual(["b1", "a1", "a2"]);
  });
});
