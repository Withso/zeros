import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Project } from "../projects-store";

const visible = vi.hoisted(() => ({ projects: [] as Project[] }));
vi.mock("../use-organization-projects", () => ({ useOrganizationProjects: () => ({ projects: visible.projects, refresh: () => {} }) }));
vi.mock("../../features/team/organization-capabilities", () => ({ localWorkShowsEverywhere: () => true }));
import { useProjectDisplayName } from "../use-project-display-name";

const project = (id: string, name: string, repoRoot: string, originUrl: string, addedAt: number): Project =>
  ({ id, name, repoRoot, repoSlug: id, originUrl, isGitRepository: true, addedAt });
const cloneA = project("a", "clone-a", "/repos/clone-a", "git@github.com:withso/fixture.git", 1);
const cloneB = project("b", "clone-b", "/repos/clone-b", "git@github.com:withso/fixture.git", 2);
const cloud = project("cloud-repository:org:github.com:withso/fixture", "fixture",
  "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", "https://github.com/withso/fixture.git", 3);

function Label({ of }: { of: Project }) {
  return createElement("span", null, useProjectDisplayName(of));
}
const label = (of: Project) => renderToStaticMarkup(createElement(Label, { of }));

describe("labels outside the sidebar header", () => {
  it("keep each Local clone's own name", () => {
    visible.projects = [cloneA, cloneB, cloud];
    expect(label(cloneA)).toBe("<span>clone-a</span>");
    expect(label(cloneB)).toBe("<span>clone-b</span>");
  });

  it("name a cloud project like its header, joining only the active organization's projects", () => {
    const folder = { ...cloneA, name: "clone-a", repoRoot: "/repos/clone-a" };
    visible.projects = [folder, cloud];
    expect(label(cloud)).toBe("<span>fixture</span>");
    const named = { ...folder, name: "Fixture App" };
    visible.projects = [named, cloud];
    expect(label(cloud)).toBe("<span>Fixture App</span>");
    // Another organization's cloud project is not in the active list, so it stays on its own.
    visible.projects = [named];
    expect(label(cloud)).toBe("<span>fixture</span>");
  });

  it("name a cloud repository after its named project unless a Local clone is joined", () => {
    const inProject = { ...cloud, cloudProjectName: "Fixture Project" };
    visible.projects = [inProject];
    expect(label(inProject)).toBe("<span>Fixture Project</span>");
    visible.projects = [cloneA, inProject];
    expect(label(inProject)).toBe("<span>fixture</span>");
  });
});
