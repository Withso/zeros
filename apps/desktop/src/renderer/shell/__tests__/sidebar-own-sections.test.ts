import { describe, expect, it } from "vitest";
import type { Workspace } from "../../platform/git";
import type { PendingWorkspaceCreate } from "../../state/pending-workspaces";
import { SIDEBAR_VIEW_DEFAULTS } from "../../state/sidebar-list-preferences";
import type { Project } from "../../state/projects-store";
import type { OwnSectionId } from "../../state/sidebar-sections";
import { deletedRowsLine } from "../../state/sidebar-section-actions";
import { sectionPaletteEntries } from "../command-palette-model";
import { addWorkspaceMatches, addWorkspaceRows } from "../sidebar-add-workspaces-model";
import { sidebarProjectionArgs } from "../sidebar-projection";
import { buildSidebarSections, buildSidebarWorkspaceEntries, sidebarDrawnItems, sidebarNeighborAfterRemoval, sidebarWorkspaceItems, type SidebarSectionId } from "../sidebar-workspace-model";

const project = (slug: string): Project => ({ id: `project-${slug}`, name: slug, repoRoot: `/repos/${slug}`, repoSlug: slug, originUrl: null, isGitRepository: true, addedAt: 1 });
const workspace = (slug: string, id: string, createdAt: number, extra: Partial<Workspace> = {}): Workspace => ({ id, repoSlug: slug, repoRoot: `/repos/${slug}`,
  branch: `zeros/${id}`, baseBranch: "main", path: `/workspaces/${slug}/${id}`, status: "in-progress", createdAt,
  archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null, ...extra } as Workspace);

const WEEK: OwnSectionId = "own-week", WAITING: OwnSectionId = "own-waiting";
const own = [{ id: WEEK, name: "This week" }, { id: WAITING, name: "Waiting" }];
const projects = [project("alpha"), project("beta"), project("empty")];
const rows = [workspace("alpha", "a1", 40), workspace("alpha", "a2", 30), workspace("beta", "b1", 20), workspace("beta", "b2", 10)];
const GROUPINGS = [null, "repository", "status", "placement", "owner", "recency", "pr"] as const;

function build(places: Record<string, SidebarSectionId | null>, options: { grouping?: (typeof GROUPINGS)[number]; workspaces?: Workspace[]; sharing?: boolean; hiddenGroups?: string[]; expanded?: Set<string>; hideEmptyGroups?: boolean; pending?: PendingWorkspaceCreate[] } = {}) {
  const { grouping = "repository", workspaces = rows, sharing = false, hiddenGroups, expanded } = options;
  const view = { ...SIDEBAR_VIEW_DEFAULTS, hideEmptyGroups: !!options.hideEmptyGroups, hiddenGroups: grouping && hiddenGroups ? { [grouping]: hiddenGroups } : {} };
  return buildSidebarSections({
    filter: grouping === "repository" ? "grouped" : grouping === "status" ? "status" : "ungrouped",
    projects, workspaces, pending: options.pending ?? [], sharing, ownSections: own, expandedWorkspaceIds: expanded,
    sectionOf: row => row.id in places ? places[row.id]! : "mine",
    ...sidebarProjectionArgs({ view, sort: "created", groupingId: grouping, projects, unifiedPlacements: false,
      signalOf: () => ({}) as never, activeAt: () => undefined, ownerOf: () => "mine", islandOf: () => null, keepWorkspaceId: null }),
  });
}
const ids = (entries: ReturnType<typeof buildSidebarWorkspaceEntries>) => sidebarWorkspaceItems(entries).map(item => item.kind === "workspace" ? item.workspace.id : item.key);
const listed = (sections: ReturnType<typeof build>) => sections.map(section => [section.label, ids(section.entries)]);

describe("own sections in the sidebar", () => {
  it.each(GROUPINGS)("stand between Pinned and Following, with My workspaces last, grouped by %s", grouping => {
    const sections = build({ b1: WEEK, a1: "pinned", b2: "following" }, { grouping, sharing: true });
    expect(listed(sections)).toEqual([["Pinned", ["a1"]], ["This week", ["b1"]], ["Waiting", []], ["Following", ["b2"]], ["My workspaces", ["a2"]]]);
    const keys = sections.flatMap(section => section.entries.map(entry => entry.key));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("group inside, without the repositories that have nothing there, and My workspaces keeps them all", () => {
    const sections = build({ b1: WEEK, b2: WEEK });
    expect(sections.map(section => section.entries.map(entry => entry.key))).toEqual([
      ["own-week:project:project-beta"], [], ["project:project-alpha", "project:project-beta", "project:project-empty"],
    ]);
    expect(build({ b1: WEEK }, { hideEmptyGroups: true }).map(section => section.label)).toEqual(["This week", "Waiting", "My workspaces"]);
  });

  it("show a row placed by hand from a group that the Group menu hides", () => {
    expect(listed(build({ b1: WEEK }, { hiddenGroups: ["project-beta"] }))).toEqual([["This week", ["b1"]], ["Waiting", []], ["My workspaces", ["a1", "a2"]]]);
  });

  it("take a parent's children along, and give a child placed itself its own row", () => {
    const family = [workspace("alpha", "parent", 40), workspace("alpha", "child", 30, { parentWorkspaceId: "parent" }), workspace("alpha", "grandchild", 20, { parentWorkspaceId: "child" })];
    const of = (places: Record<string, SidebarSectionId>, expanded = new Set(["parent", "child"])) => Object.fromEntries(listed(build(places, { workspaces: family, expanded })));
    expect(of({ parent: WEEK })).toEqual({ "This week": ["parent", "child", "grandchild"], Waiting: [], "My workspaces": [] });
    expect(of({ parent: WEEK, child: WAITING })).toEqual({ "This week": ["parent"], Waiting: ["child", "grandchild"], "My workspaces": [] });
    expect(of({ parent: "pinned", child: WEEK }, new Set())).toEqual({ Pinned: ["parent"], "This week": ["child"], Waiting: [], "My workspaces": [] });
    // Both placed in one section: each has its own row, neither folds the other away.
    expect(of({ parent: WEEK, child: WEEK }, new Set())["This week"]).toEqual(["parent", "child"]);
  });

  it("leave a teammate's workspace that is in no section on Home, even under a parent in one", () => {
    const family = [workspace("alpha", "parent", 40), workspace("alpha", "theirs", 30, { parentWorkspaceId: "parent" })];
    expect(listed(build({ parent: WEEK, theirs: null }, { workspaces: family, sharing: true, expanded: new Set(["parent"]) })))
      .toEqual([["This week", ["parent"]], ["Waiting", []], ["My workspaces", []]]);
  });

  it("fold apart: the section itself, and a repository in it", () => {
    const drawn = (state: Partial<Parameters<typeof sidebarDrawnItems>[1]>) =>
      sidebarDrawnItems(build({ b1: WEEK }), { collapsedSections: [], collapsedGroups: [], collapsedRepositories: new Set(), activeSelectionKey: null, ...state })
        .flatMap(item => item.kind === "workspace" ? [item.workspace.id] : []);
    expect(drawn({})).toEqual(["b1", "a1", "a2", "b2"]);
    expect(drawn({ collapsedSections: [WEEK] })).toEqual(["a1", "a2", "b2"]);
    expect(drawn({ collapsedSections: [WEEK], activeSelectionKey: "b1" })).toEqual(["b1", "a1", "a2", "b2"]);
    expect(drawn({ collapsedRepositories: new Set(["own-week:project-beta"]) })).toEqual(["a1", "a2", "b2"]);
    expect(drawn({ collapsedRepositories: new Set(["project-beta"]) })).toEqual(["b1", "a1", "a2"]);
  });

  it("lead to the row above on screen after a removal, across the section line", () => {
    const entries = build({ b1: WEEK, b2: WAITING }).flatMap(section => section.entries);
    const next = sidebarNeighborAfterRemoval(entries, rows[3]!, {});
    expect(next?.kind === "workspace" && next.workspace.id).toBe("b1");
  });
});

describe("a workspace that is still being made", () => {
  const pending = (token: string, extra: Partial<PendingWorkspaceCreate> = {}): PendingWorkspaceCreate =>
    ({ token, repoRoot: "/repos/alpha", repoSlug: "alpha", organizationId: null, placement: "local", startedAt: 1, ...extra });
  const shown = (create: PendingWorkspaceCreate, options: Parameters<typeof build>[1] = {}) =>
    Object.fromEntries(listed(build({ a1: "pinned" }, { workspaces: [rows[0]!], pending: [create], sharing: true, ...options })));

  it.each(GROUPINGS)("shows in the section chosen in Create, and nowhere else, grouped by %s", grouping => {
    expect(shown(pending("new", { sectionId: WAITING }), { grouping })).toEqual({ Pinned: ["a1"], "This week": [], Waiting: ["pending:new"], "My workspaces": [] });
    expect(shown(pending("new"), { grouping })["My workspaces"]).toEqual(["pending:new"]);
  });

  it("goes to My workspaces when its section is gone, and shows past a hidden group", () => {
    expect(shown(pending("new", { sectionId: "own-gone" }))["My workspaces"]).toEqual(["pending:new"]);
    expect(shown(pending("new", { sectionId: WEEK }), { hiddenGroups: ["project-alpha"] })["This week"]).toEqual(["pending:new"]);
  });

  it("shows a first cloud workspace in its section, before its repository is known here", () => {
    const cloud = pending("cloud", { repoRoot: "cloud-create:1", repoSlug: "cloud-new", placement: "cloud", organizationId: "org",
      repository: { name: "fresh", originUrl: "https://github.com/withso/fresh.git" }, sectionId: WEEK });
    expect(shown(cloud)["This week"]).toEqual(["pending:cloud"]);
  });
});

describe("what Add workspaces offers", () => {
  const family = [workspace("alpha", "parent", 40, { title: "Launch page" }), workspace("alpha", "child", 30, { parentWorkspaceId: "parent" }), ...rows.slice(2),
    workspace("beta", "far", 5, { placement: "remote" } as Partial<Workspace>), workspace("beta", "theirs", 4)];
  const all = new Set(family.map(row => row.id));
  const offered = (places: Record<string, SidebarSectionId | null>, visible = family) => addWorkspaceRows({
    target: WEEK, repositoryName: project => `${project.name} repo`,
    sections: build(places, { workspaces: family, expanded: all, sharing: true }),
    listed: build(places, { workspaces: visible, expanded: all, sharing: true }),
  });

  it("lists every workspace that isn't there yet, unsorted ones first and pinned ones last, with where each is now", () => {
    expect(offered({ b1: "pinned", b2: WAITING, theirs: "following" }).map(row => [row.workspace.id, row.repository, row.place])).toEqual([
      ["parent", "alpha repo", "My workspaces"], ["child", "alpha repo", "My workspaces"], ["theirs", "beta repo", "Following"],
      ["b2", "beta repo", "Waiting"], ["b1", "beta repo", "Pinned"],
    ]);
    // A child that came along with its parent is there already.
    expect(offered({ parent: WEEK, b1: WEEK, b2: WEEK, theirs: null })).toEqual([]);
  });

  it("offers the ones a filter hides too, and knows that they stay hidden", () => {
    const rows = offered({ theirs: null }, family.filter(row => row.repoSlug !== "beta"));
    expect(rows.map(row => [row.workspace.id, row.filtered])).toEqual([["parent", false], ["child", false], ["b1", true], ["b2", true]]);
  });

  it("finds one by its name and by its repository", () => {
    const found = (query: string) => offered({ theirs: null }).filter(row => addWorkspaceMatches(row, query)).map(row => row.workspace.id);
    expect(found("  ")).toEqual(["parent", "child", "b1", "b2"]);
    expect(found("LAUNCH")).toEqual(["parent"]);
    expect(found("beta 1")).toEqual(["b1"]);
    expect(found("nothing")).toEqual([]);
  });
});

describe("what a deleted section says", () => {
  it("names each place its rows went to, and nothing for an empty one", () => {
    expect(deletedRowsLine([])).toBeUndefined();
    expect(deletedRowsLine(["mine"])).toBe("1 workspace moved to My workspaces");
    expect(deletedRowsLine(["mine", "following", "mine", null])).toBe("2 workspaces moved to My workspaces, 1 to Following, 1 to Home");
    expect(deletedRowsLine([null])).toBe("1 workspace moved to Home");
  });
});

describe("sections in ⌘K", () => {
  const sections = own.map(section => ({ ...section, workspaceIds: [], collapsed: false }));
  const calls: string[] = [];
  const entries = (options: Partial<Parameters<typeof sectionPaletteEntries>[0]> = {}) => sectionPaletteEntries({ sections, current: null, movable: true, nameable: true,
    create: () => calls.push("new"), move: section => calls.push(section.name), remove: section => calls.push(`remove ${section.name}`), ...options });
  const labels = (options?: Parameters<typeof entries>[0]) => entries(options).map(entry => [entry.label, !!entry.searchOnly]);

  it("offers a new section, and the open workspace's moves once something is typed", () => {
    expect(labels()).toEqual([["New section", false], ["Move workspace to This week", true], ["Move workspace to Waiting", true]]);
    expect(labels({ current: sections[0] })).toEqual([["New section", false], ["Move workspace to Waiting", true], ["Remove workspace from This week", true]]);
    expect(labels({ movable: false, current: sections[0] })).toEqual([["New section", false]]);
    expect(labels({ nameable: false, sections: [] })).toEqual([]);
    for (const entry of entries({ current: sections[0] })) if (entry.target.type === "section") entry.target.run();
    expect(calls).toEqual(["new", "Waiting", "remove This week"]);
  });
});
