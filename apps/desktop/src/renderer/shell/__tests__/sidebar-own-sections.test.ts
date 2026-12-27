import { describe, expect, it } from "vitest";
import type { Workspace } from "../../platform/git";
import type { PendingWorkspaceCreate } from "../../state/pending-workspaces";
import { SIDEBAR_VIEW_DEFAULTS } from "../../state/sidebar-list-preferences";
import type { Project } from "../../state/projects-store";
import type { MovableSectionId } from "../../state/sidebar-section-layout";
import { OWN_SECTION_VIEW_DEFAULTS, type OwnSectionView } from "../../state/sidebar-section-view";
import type { OwnSectionId } from "../../state/sidebar-sections";
import { deletedRowsLine } from "../../state/sidebar-section-actions";
import { sectionPaletteEntries } from "../command-palette-model";
import { addWorkspaceMatches, addWorkspaceRows } from "../sidebar-add-workspaces-model";
import { sidebarProjectionArgs } from "../sidebar-projection";
import { filterSidebarWorkspaces, NO_SIGNAL, sidebarFilterCounts, type SidebarWorkspaceSignal } from "../sidebar-view-model";
import { buildSidebarSections, buildSidebarWorkspaceEntries, sidebarDrawnItems, sidebarNeighborAfterRemoval, sidebarWorkspaceItems, sectionHolding, sectionRowCount, withoutHiddenSections, type SidebarSectionId } from "../sidebar-workspace-model";

const project = (slug: string): Project => ({ id: `project-${slug}`, name: slug, repoRoot: `/repos/${slug}`, repoSlug: slug, originUrl: null, isGitRepository: true, addedAt: 1 });
const workspace = (slug: string, id: string, createdAt: number, extra: Partial<Workspace> = {}): Workspace => ({ id, repoSlug: slug, repoRoot: `/repos/${slug}`,
  branch: `zeros/${id}`, baseBranch: "main", path: `/workspaces/${slug}/${id}`, status: "in-progress", createdAt,
  archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null, ...extra } as Workspace);

const WEEK: OwnSectionId = "own-week", WAITING: OwnSectionId = "own-waiting";
const own = [{ id: WEEK, name: "This week" }, { id: WAITING, name: "Waiting" }];
const projects = [project("alpha"), project("beta"), project("empty")];
const rows = [workspace("alpha", "a1", 40), workspace("alpha", "a2", 30), workspace("beta", "b1", 20), workspace("beta", "b2", 10)];
const GROUPINGS = [null, "repository", "status", "placement", "owner", "recency", "pr"] as const;

function build(places: Record<string, SidebarSectionId | null>, options: { grouping?: (typeof GROUPINGS)[number]; workspaces?: Workspace[]; sharing?: boolean; sectionOrder?: MovableSectionId[]; hiddenGroups?: string[]; expanded?: Set<string>; hideEmptyGroups?: boolean; pending?: PendingWorkspaceCreate[] } = {}) {
  const { grouping = "repository", workspaces = rows, sharing = false, hiddenGroups, expanded } = options;
  const view = { ...SIDEBAR_VIEW_DEFAULTS, hideEmptyGroups: !!options.hideEmptyGroups, hiddenGroups: grouping && hiddenGroups ? { [grouping]: hiddenGroups } : {} };
  return buildSidebarSections({
    filter: grouping === "repository" ? "grouped" : grouping === "status" ? "status" : "ungrouped",
    projects, workspaces, pending: options.pending ?? [], sharing, ownSections: own, sectionOrder: options.sectionOrder, expandedWorkspaceIds: expanded,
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

  it.each(GROUPINGS)("take the order the person gave them, with My workspaces last in any, grouped by %s", grouping => {
    const order = (sectionOrder: MovableSectionId[]) => build({ b1: WEEK, a1: "pinned", b2: "following" }, { grouping, sharing: true, sectionOrder }).map(section => section.label);
    expect(order(["following", WAITING, "pinned", WEEK])).toEqual(["Following", "Waiting", "Pinned", "This week", "My workspaces"]);
    expect(order([WAITING, "own-gone"])).toEqual(["Pinned", "Waiting", "This week", "Following", "My workspaces"]);
  });

  it("leave the list with their rows when hidden, except the open workspace", () => {
    const sections = build({ b1: WEEK, b2: WEEK, a1: "pinned" });
    const shown = (keep: string | null) => withoutHiddenSections(sections, [WEEK, "pinned", "following"], keep);
    expect(listed(shown(null))).toEqual([["Waiting", []], ["My workspaces", ["a2"]]]);
    expect(listed(shown("b2"))).toEqual([["This week", ["b2"]], ["Waiting", []], ["My workspaces", ["a2"]]]);
    expect(shown("b2")[0]!.concealed).toBe(true);
    expect(sidebarDrawnItems(shown("b2"), { collapsedSections: [WEEK], collapsedGroups: [], collapsedRepositories: new Set(), activeSelectionKey: "b2" })).toHaveLength(2);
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
  const signals: Record<string, Partial<SidebarWorkspaceSignal>> = { child: { working: true }, b1: { unread: true } };
  /** `visible` is what the list's filters leave; `views` are the sections' own. */
  const offered = (places: Record<string, SidebarSectionId | null>, visible = family, views: Partial<Record<OwnSectionId, Partial<OwnSectionView>>> = {}, grouping: "repository" | "status" = "repository") => {
    const ownSections = own.map(section => views[section.id] ? { ...section, view: { ...OWN_SECTION_VIEW_DEFAULTS, ...views[section.id] } } : section);
    return addWorkspaceRows({ target: WEEK, workspaces: family, ownSections, repositoryName: project => `${project.name} repo`,
      build: instead => buildSidebarSections({ filter: grouping === "status" ? "status" : "grouped", projects, workspaces: visible, allWorkspaces: family, pending: [], sharing: true, ownSections,
        sectionOf: row => row.id in places ? places[row.id]! : "mine",
        ...sidebarProjectionArgs({ view: SIDEBAR_VIEW_DEFAULTS, sort: "created", groupingId: grouping, projects, unifiedPlacements: false,
          signalOf: row => ({ ...NO_SIGNAL, ...signals[row.id] }), activeAt: () => undefined, ownerOf: () => "mine", islandOf: () => null, keepWorkspaceId: null }),
        ...instead }) });
  };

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

  it("reads a section's own Group and Filter: what stands in it now, and what it would hide", () => {
    const filtered = (rows: ReturnType<typeof offered>) => rows.map(row => [row.workspace.id, row.place, row.filtered]);
    // Another section hides b2, which this one shows; this one hides all that is read.
    expect(filtered(offered({ theirs: null, b1: WAITING, b2: WAITING }, family, { [WAITING]: { unreadOnly: true } }))).toEqual([
      ["parent", "My workspaces", false], ["child", "My workspaces", false], ["b1", "Waiting", false], ["b2", "Waiting", false]]);
    expect(filtered(offered({ theirs: null }, family, { [WEEK]: { unreadOnly: true } })).filter(([, , hidden]) => !hidden).map(([id]) => id)).toEqual(["b1"]);
    // The list's groups part this child from its parent; without groups it came along.
    const without = (view: Partial<OwnSectionView>) => offered({ theirs: null, parent: WEEK }, family, { [WEEK]: view }, "status").map(row => row.workspace.id);
    expect(without({ sort: "name" })).toEqual(expect.arrayContaining(["child", "b1", "b2"]));
    expect(without({ group: "none", statuses: ["idle"] })).toEqual(["b1", "b2"]);
  });

  it("finds one by its name and by its repository", () => {
    const found = (query: string) => offered({ theirs: null }).filter(row => addWorkspaceMatches(row, query)).map(row => row.workspace.id);
    expect(found("  ")).toEqual(["parent", "child", "b1", "b2"]);
    expect(found("LAUNCH")).toEqual(["parent"]);
    expect(found("beta 1")).toEqual(["b1"]);
    expect(found("nothing")).toEqual([]);
  });
});

describe("a section's own Group, Sort and Filter", () => {
  const signals: Record<string, Partial<SidebarWorkspaceSignal>> = { a2: { working: true }, b1: { awaiting: "input", unread: true }, b2: { unread: true } };
  const signalOf = (row: Workspace) => ({ ...NO_SIGNAL, ...signals[row.id] });
  const hidden = (section: { hidden?: readonly Workspace[] } | undefined) => section?.hidden?.map(row => row.id);
  const pr = (prState: string) => ({ prNumber: 7, prState, prUrl: "https://github.com/example/alpha/pull/7" }) as Partial<Workspace>;
  /** a1, a2, b1 and b2 in This week, which has `own`; the rest stays in My workspaces. */
  function week(own: Partial<OwnSectionView>, options: { grouping?: (typeof GROUPINGS)[number]; workspaces?: Workspace[]; places?: Record<string, SidebarSectionId | null>;
    view?: Partial<typeof SIDEBAR_VIEW_DEFAULTS>; repositoryIds?: string[]; open?: string; expanded?: Set<string>; pending?: PendingWorkspaceCreate[] } = {}) {
    const { grouping = "repository", workspaces = rows, places = { a1: WEEK, a2: WEEK, b1: WEEK, b2: WEEK } } = options;
    const view = { ...SIDEBAR_VIEW_DEFAULTS, ...options.view };
    return buildSidebarSections({
      filter: grouping === "repository" ? "grouped" : grouping === "status" ? "status" : "ungrouped", projects, pending: options.pending ?? [], sharing: false,
      workspaces: filterSidebarWorkspaces(workspaces, view, signalOf), allWorkspaces: workspaces, repositoryIds: options.repositoryIds, expandedWorkspaceIds: options.expanded,
      ownSections: [{ id: WEEK, name: "This week", view: { ...OWN_SECTION_VIEW_DEFAULTS, ...own } }, { id: WAITING, name: "Waiting" }],
      sectionOf: row => places[row.id] ?? "mine",
      ...sidebarProjectionArgs({ view, sort: "created", groupingId: grouping, projects, unifiedPlacements: false, signalOf, activeAt: () => undefined,
        ownerOf: () => "mine", islandOf: () => null, keepWorkspaceId: options.open ?? null }),
    });
  }
  const shown = (sections: ReturnType<typeof week>) => ids(sections[0]!.entries);
  const kinds = (section: ReturnType<typeof week>[number]) => [...new Set(section.entries.map(entry => entry.kind))];

  it.each(GROUPINGS)("Group: None puts its rows straight under the name while the list is grouped by %s", grouping => {
    const sections = week({ group: "none" }, { grouping, places: { a1: WEEK, b1: WEEK, b2: WAITING }, view: { thenBy: grouping === "status" ? "repository" : "status" } });
    expect(kinds(sections[0]!)).toEqual(["row"]);
    expect(shown(sections)).toEqual(["a1", "b1"]);
    if (grouping) for (const section of sections.slice(1)) expect(kinds(section), section.label).not.toContain("row");
  });

  it("Group: None keeps a child under its parent that the list's groups would part", () => {
    const family = [workspace("alpha", "a1", 40), workspace("alpha", "a2", 30, { parentWorkspaceId: "a1" })];
    const under = (own: Partial<OwnSectionView>) => listed(week(own, { grouping: "status", workspaces: family, places: { a1: WEEK }, expanded: new Set(["a1"]) }));
    expect(under({})).toEqual([["This week", ["a1"]], ["Waiting", []], ["My workspaces", ["a2"]]]);
    expect(under({ group: "none" })).toEqual([["This week", ["a1", "a2"]], ["Waiting", []], ["My workspaces", []]]);
  });

  it("Sort orders this section alone, with its own direction and the list's Needs you on top", () => {
    const own = { group: "none", sort: "created", direction: "asc" } as const;
    expect(shown(week(own))).toEqual(["b2", "b1", "a2", "a1"]);
    expect(shown(week(own, { view: { needsYouFirst: true } }))).toEqual(["b2", "b1", "a2", "a1"]);
    expect(shown(week({ group: "none", sort: "name" }, { view: { direction: "asc", needsYouFirst: true } }))).toEqual(["b1", "b2", "a1", "a2"]);
    const other = week(own, { places: { a1: WEEK, a2: WEEK, b1: WAITING, b2: WAITING }, view: { direction: "desc" } });
    expect(listed(other).slice(0, 2)).toEqual([["This week", ["a2", "a1"]], ["Waiting", ["b1", "b2"]]]);
  });

  it("Filter hides rows without moving them out, and says how many", () => {
    const sections = week({ statuses: ["needs-you"] }, { places: { a1: WEEK, a2: WEEK, b1: WEEK } });
    expect(listed(sections)).toEqual([["This week", ["b1"]], ["Waiting", []], ["My workspaces", ["b2"]]]);
    expect(sections.map(hidden)).toEqual([["a1", "a2"], [], undefined]);
    expect(shown(week({ unreadOnly: true }))).toEqual(["b1", "b2"]);
    const none = week({ prStates: ["merged"] });
    expect(shown(none)).toEqual([]);
    expect(hidden(none[0])).toHaveLength(4);
    const merged = [workspace("alpha", "a1", 40, pr("merged")), workspace("alpha", "a2", 30, pr("ready")), rows[2]!];
    expect(shown(week({ prStates: ["merged", "none"], statuses: ["idle", "needs-you"] }, { workspaces: merged }))).toEqual(["a1", "b1"]);
  });

  it("never brings back what View hides, and counts those too", () => {
    const sections = week({ unreadOnly: true }, { view: { statuses: ["needs-you", "working"] } });
    expect([shown(sections), hidden(sections[0])]).toEqual([["b1", "b2"], ["a1", "a2"]]);
    const oneRepository = week({ statuses: ["working"] }, { repositoryIds: ["project-alpha"] });
    expect([shown(oneRepository), hidden(oneRepository[0])]).toEqual([["a2"], ["a1", "b1", "b2"]]);
    // Without a filter of its own the count still says so.
    expect(week({}, { view: { statuses: ["working"] } }).map(section => [ids(section.entries), hidden(section)])).toEqual([[["a2"], ["a1", "b1", "b2"]], [[], []], [[], undefined]]);
    // The choices count what View leaves.
    expect(sidebarFilterCounts(sections[0]!.workspaces!, signalOf, () => null)).toMatchObject({ statuses: { "needs-you": 2, working: 1, idle: 0 }, prStates: { none: 3 } });
  });

  it("doesn't count a workspace whose repository is gone, or a row it shows elsewhere", () => {
    const orphan = { ...workspace("gone", "g1", 5), id: "g1" };
    expect(week({}, { workspaces: [...rows, orphan], places: { a1: WEEK, g1: WEEK } })[0]!.hidden).toEqual([]);
    // View hides the parent, so its child is a row of My workspaces for now.
    const family = [workspace("alpha", "a1", 40), workspace("alpha", "a2", 30, { parentWorkspaceId: "a1" })];
    const sections = week({}, { workspaces: family, places: { a1: WEEK }, view: { statuses: ["working"] } });
    expect(sections.map(section => [ids(section.entries), hidden(section)])).toEqual([[[], ["a1"]], [[], []], [["a2"], undefined]]);
  });

  it("keeps the open workspace, which stops matching as soon as it is read", () => {
    expect(shown(week({ unreadOnly: true }, { open: "a1" }))).toEqual(["a1", "b1", "b2"]);
    expect(shown(week({ statuses: ["working"] }, { open: "b1", grouping: null }))).toEqual(["a2", "b1"]);
  });

  it("filters a parent and its children one by one, inside the section", () => {
    const family = [workspace("alpha", "a1", 40), workspace("alpha", "a2", 30, { parentWorkspaceId: "a1" })];
    const only = (statuses: OwnSectionView["statuses"]) => listed(week({ statuses }, { workspaces: family, places: { a1: WEEK } }));
    expect(only(["working"])).toEqual([["This week", ["a2"]], ["Waiting", []], ["My workspaces", []]]);
    expect(only(["idle"])).toEqual([["This week", ["a1"]], ["Waiting", []], ["My workspaces", []]]);
  });

  it("counts a child only while it has a row: not when it is folded under its parent", () => {
    const family = [workspace("alpha", "a1", 40), workspace("alpha", "a2", 30, { parentWorkspaceId: "a1" }), workspace("alpha", "a3", 20, { parentWorkspaceId: "a2" })];
    const count = (own: Partial<OwnSectionView>, options: Parameters<typeof week>[1] = {}) => {
      const section = week(own, { workspaces: family, places: { a1: WEEK }, ...options })[0]!;
      return [ids(section.entries), hidden(section)];
    };
    const expanded = new Set(["a1", "a2"]);
    expect(count({})).toEqual([["a1"], []]);
    expect(count({ unreadOnly: true })).toEqual([[], ["a1"]]);
    expect(count({}, { repositoryIds: ["project-beta"] })).toEqual([[], ["a1"]]);
    expect(count({}, { view: { unreadOnly: true } })).toEqual([[], ["a1"]]);
    expect(count({ unreadOnly: true }, { expanded })).toEqual([[], ["a1", "a2", "a3"]]);
    expect(count({ statuses: ["working"] }, { expanded })).toEqual([["a2"], ["a1", "a3"]]);
    // One placed by hand always has a row of its own.
    expect(count({ unreadOnly: true }, { places: { a1: WEEK, a3: WEEK } })).toEqual([[], ["a1", "a3"]]);
    expect(count({}, { places: { a1: WEEK, a3: WEEK }, view: { unreadOnly: true } })).toEqual([[], ["a1", "a3"]]);
    // View leaves only the middle one, a row of My workspaces for now: the last one still has a parent to fold under.
    expect(count({}, { view: { statuses: ["working"] } })).toEqual([[], ["a1"]]);
  });

  it("reads a cloud workspace as the list does: what it waits for, and the state of its pull request", () => {
    const cloud = (id: string, createdAt: number, extra?: Partial<Workspace>) => ({ ...workspace("alpha", id, createdAt, extra), id: `cloud://org/${id}`, path: `cloud://org/${id}`, placement: "cloud" }) as Workspace;
    const mine = cloud("mine", 40, pr("ready")), theirs = cloud("theirs", 30, pr("ready")), quiet = cloud("quiet", 20);
    const cloudWeek = (own: Partial<OwnSectionView>) => buildSidebarSections({
      filter: "ungrouped", projects, pending: [], sharing: true, workspaces: [rows[0]!, mine, theirs, quiet],
      ownSections: [{ id: WEEK, name: "This week", view: { ...OWN_SECTION_VIEW_DEFAULTS, ...own } }], sectionOf: row => row === quiet ? "following" : WEEK,
      ...sidebarProjectionArgs({ view: SIDEBAR_VIEW_DEFAULTS, sort: "created", groupingId: null, projects, unifiedPlacements: true, activeAt: () => undefined, keepWorkspaceId: null,
        signalOf: row => ({ ...NO_SIGNAL, working: row === mine }), ownerOf: row => row === theirs ? "following" : "mine", islandOf: row => row === theirs ? "merge-conflicts" : null }),
    });
    const seen = (own: Partial<OwnSectionView>) => cloudWeek(own).map(section => [section.label, ids(section.entries), hidden(section)?.length]);
    expect(seen({ statuses: ["working"] })).toEqual([["This week", [mine.id], 2], ["Following", [quiet.id], undefined], ["My workspaces", [], undefined]]);
    expect(seen({ prStates: ["conflicts"] })[0]).toEqual(["This week", [theirs.id], 2]);
    expect(sidebarFilterCounts(cloudWeek({})[0]!.workspaces!, () => NO_SIGNAL, row => row === theirs ? "merge-conflicts" : null).prStates).toMatchObject({ open: 1, conflicts: 1, none: 1 });
  });

  it("still holds the rows that its filter hides, for a drag and for the count in View", () => {
    const sections = week({ unreadOnly: true }, { view: { statuses: ["needs-you", "working"] } });
    expect([shown(sections), sectionHolding(sections, "a2")?.id]).toEqual([["b1", "b2"], WEEK]);
    // Three, not four: View's own filter hides a1.
    expect(sections.map(sectionRowCount)).toEqual([3, 0, 0]);
    expect(sectionHolding(sections, "gone")).toBeUndefined();
  });

  it("counts all of a hidden section's rows, though only the open workspace is drawn", () => {
    const [concealed] = withoutHiddenSections(week({ statuses: ["needs-you"] }, { places: { a1: WEEK, b1: WEEK, b2: WEEK } }), [WEEK], "b2");
    expect([ids(concealed!.entries), hidden(concealed)]).toEqual([["b2"], ["b1", "a1"]]);
  });

  it("shows a workspace that is still being made, whatever its Group and Filter", () => {
    const create: PendingWorkspaceCreate = { token: "new", repoRoot: "/repos/alpha", repoSlug: "alpha", organizationId: null, placement: "local", startedAt: 1, sectionId: WEEK };
    const section = week({ group: "none", statuses: ["working"] }, { pending: [create] })[0]!;
    expect([kinds(section), ids(section.entries).sort(), hidden(section)]).toEqual([["row"], ["a2", "pending:new"], ["a1", "b1", "b2"]]);
  });

  it("is where an archive lands: never on a row that the section hides", () => {
    // The departing row is the open one, as pickRepointTarget passes it.
    const entries = week({ group: "none", statuses: ["needs-you"] }, { open: "a1" }).flatMap(section => section.entries);
    const next = sidebarNeighborAfterRemoval(entries, rows[0]!, {});
    expect(next?.kind === "workspace" && next.workspace.id).toBe("b1");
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
  const entries = (options: Partial<Parameters<typeof sectionPaletteEntries>[0]> = {}) => sectionPaletteEntries({ sections, current: null, off: false, movable: true, nameable: true, setOff: off => calls.push(off ? "hide" : "show"),
    create: () => calls.push("new"), move: section => calls.push(section.name), remove: section => calls.push(`remove ${section.name}`), ...options });
  const labels = (options?: Parameters<typeof entries>[0]) => entries(options).map(entry => [entry.label, !!entry.searchOnly]);

  it("offers a new section, and Show sections and the open workspace's moves once something is typed", () => {
    expect(labels()).toEqual([["New section", false], ["Hide sections", true], ["Move workspace to This week", true], ["Move workspace to Waiting", true]]);
    expect(labels({ current: sections[0] })).toEqual([["New section", false], ["Hide sections", true], ["Move workspace to Waiting", true], ["Remove workspace from This week", true]]);
    expect(labels({ movable: false, current: sections[0], off: true })).toEqual([["New section", false], ["Show sections", true]]);
    expect(labels({ nameable: false, sections: [] })).toEqual([]);
    for (const entry of entries({ current: sections[0] })) if (entry.target.type === "section") entry.target.run();
    expect(calls).toEqual(["new", "hide", "Waiting", "remove This week"]);
  });
});
