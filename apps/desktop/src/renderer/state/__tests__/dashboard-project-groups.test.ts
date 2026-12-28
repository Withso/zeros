import { describe, expect, it, vi } from "vitest";
vi.mock("../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../config/release-channel")>()),
  isFeatureEnabled: () => true,
}));
import type { Workspace } from "../../platform/git";
import type { Project } from "../projects-store";
import { projectGroupLookup } from "../project-identity";
import { dashboardPendingRepository, dashboardRowBuilder } from "../../features/dashboard/dashboard-model";
import { workspacePaletteEntries } from "../../shell/command-palette-model";

const local: Project = { id: "local-zeros", name: "Zeros", repoRoot: "/repos/zeros", repoSlug: "zeros",
  originUrl: "git@github.com:withso/zeros.git", isGitRepository: true, addedAt: 1 };
const cloud: Project = { id: "cloud-repository:org:github.com:withso/zeros", name: "zeros",
  repoRoot: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
  repoSlug: "cloud-org:github.com:withso/zeros", originUrl: "https://github.com/withso/zeros.git", isGitRepository: true, addedAt: 2 };
const cloudRow = {
  id: cloud.repoRoot, path: cloud.repoRoot, repoRoot: cloud.repoRoot, repoSlug: cloud.repoSlug, branch: "zeros/x", baseBranch: "main",
  status: "in-progress", createdAt: 1, archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null,
  agentId: null, lastActiveAt: null, placement: "cloud", organizationId: "11111111-1111-4111-8111-111111111111",
} as Workspace;

describe("lists name one repository once", () => {
  const projects = [local, cloud];
  it("Dashboard reads a cloud row as its joined project's default folder", () => {
    expect(dashboardRowBuilder(projects, [], new Map(), projectGroupLookup(projects))(cloudRow)).toMatchObject({ project: local, repoName: "Zeros" });
    expect(dashboardRowBuilder(projects, [], new Map())(cloudRow)).toMatchObject({ project: cloud, repoName: "zeros" });
  });

  it("the palette names a cloud row by the same project", () => {
    expect(workspacePaletteEntries([cloudRow], projects, "all", projectGroupLookup(projects))[0].detail).toContain("Zeros");
    expect(workspacePaletteEntries([cloudRow], projects, "all")[0].detail).toContain("zeros");
  });

  it("name a cloud repository after its named project only while no Local clone is joined", () => {
    const named = { ...cloud, cloudProjectName: "Zeros App" };
    const byOwner = new Map([[named.repoSlug, named]]);
    // A lone side has no group, so this also stands for the lookup being off.
    const lookup = projectGroupLookup([named]);
    expect(dashboardRowBuilder([named], [], new Map(), lookup)(cloudRow)).toMatchObject({ project: named, repoName: "Zeros App" });
    expect(dashboardPendingRepository(named, byOwner, lookup)).toEqual({ project: named, repoName: "Zeros App" });
    expect(workspacePaletteEntries([cloudRow], [named], "all", lookup)[0].detail).toContain("Zeros App");
    const joined = [local, named];
    expect(dashboardRowBuilder(joined, [], new Map(), projectGroupLookup(joined))(cloudRow)).toMatchObject({ project: local, repoName: "Zeros" });
    expect(workspacePaletteEntries([cloudRow], joined, "all", projectGroupLookup(joined))[0].detail).not.toContain("Zeros App");
  });

  it("the palette names each organization's cloud row by its own group, and a Local clone by its own name", () => {
    const orgB = "33333333-3333-4333-8333-333333333333";
    const named = { ...cloud, cloudProjectName: "Zeros App" };
    const cloudB: Project = { ...cloud, id: `cloud-repository:${orgB}:github.com:withso/zeros`, repoSlug: `cloud-${orgB}:github.com:withso/zeros`,
      repoRoot: `cloud://${orgB}/44444444-4444-4444-8444-444444444444`, addedAt: 3 };
    const rowB = { ...cloudRow, id: cloudB.repoRoot, path: cloudB.repoRoot, repoRoot: cloudB.repoRoot, repoSlug: cloudB.repoSlug, organizationId: orgB } as Workspace;
    const everyProject = [named, cloudB];
    // Organization B active: its lookup holds only its own cloud group.
    const detailB = workspacePaletteEntries([rowB], everyProject, "all", projectGroupLookup([cloudB]))[0].detail;
    expect(detailB).toContain("zeros");
    expect(detailB).not.toContain("Zeros App");
    // Personal: a Local clone keeps its name, joined or not.
    const clone = { ...local, name: "Zeros Clone" };
    const localRow = { ...cloudRow, id: "/repos/zeros-ws", path: "/repos/zeros-ws", repoRoot: clone.repoRoot, repoSlug: clone.repoSlug,
      placement: "local", organizationId: null } as unknown as Workspace;
    for (const lookup of [projectGroupLookup([clone]), projectGroupLookup([clone, named])])
      expect(workspacePaletteEntries([localRow], [clone, named], "all", lookup)[0].detail).toContain("Zeros Clone");
  });

  it("name the repository rather than a clone folder named after its path", () => {
    const clone = { ...local, name: "zz-vlater-batch2-folder", repoRoot: "/repos/zz-vlater-batch2-folder" };
    const joined = [clone, cloud];
    expect(dashboardRowBuilder(joined, [], new Map(), projectGroupLookup(joined))(cloudRow)).toMatchObject({ project: clone, repoName: "zeros" });
    expect(workspacePaletteEntries([cloudRow], joined, "all", projectGroupLookup(joined))[0].detail).not.toContain("zz-vlater");
  });

  it("name a pending create as its row will be named once it lands", () => {
    const clone = { ...local, name: "zz-vlater-batch2-folder", repoRoot: "/repos/zz-vlater-batch2-folder" };
    const joined = [clone, cloud];
    const byOwner = new Map([[clone.repoRoot, clone], [cloud.repoSlug, cloud]]);
    const lookup = projectGroupLookup(joined);
    const landed = dashboardRowBuilder(joined, [], new Map(), lookup)(cloudRow);
    expect(dashboardPendingRepository(cloud, byOwner, lookup)).toEqual({ project: landed.project, repoName: landed.repoName });
    expect(dashboardPendingRepository(clone, byOwner, lookup)).toEqual({ project: clone, repoName: "zeros" });
    expect(dashboardPendingRepository({ repoRoot: "", repoSlug: "unknown", repository: { name: "fixture", originUrl: "" } }, byOwner, lookup))
      .toEqual({ project: null, repoName: "fixture" });
  });
});

it("resolves Local rows to their own folder regardless of duplicate slug order", () => {
  const other = { ...local, id: "other", name: "Other", repoRoot: "/other/zeros", originUrl: null };
  const row = { ...cloudRow, placement: "local", id: "ws_copy", path: "/worktree",
    repoRoot: local.repoRoot, repoSlug: local.repoSlug } as Workspace;
  for (const copies of [[local, other], [other, local]]) {
    expect(dashboardRowBuilder(copies, [], new Map())(row).project).toBe(local);
    const byRoot = new Map(copies.map(p => [p.repoRoot, p]));
    expect(dashboardPendingRepository(row, byRoot).project).toBe(local);
    expect(workspacePaletteEntries([row], copies, "all")[0].detail).toContain(local.name);
  }
});
