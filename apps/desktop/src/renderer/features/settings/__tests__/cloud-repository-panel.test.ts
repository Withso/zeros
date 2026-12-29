import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudV2Build, CloudV2Computer } from "../../../platform/cloud-v2";

const state = vi.hoisted(() => ({
  role: "owner" as string,
  data: undefined as CloudV2Computer | undefined,
}));
vi.mock("../../team/team-store", () => ({
  getOrganizationStoreGeneration: () => 0,
  getTeamStoreState: () => ({ me: null }),
  useActiveOrganization: () => ({ id: "11111111-1111-4111-8111-111111111111", isPersonal: false, role: state.role }),
  useTeams: () => ({ me: { user: { id: "22222222-2222-4222-8222-222222222222" } } }),
}));
vi.mock("../../../state/use-cached-read", () => ({
  useCachedRead: () => ({ data: state.data, error: null, loading: false, refresh: () => {} }),
}));
vi.mock("../cloud-repository-chooser", () => ({ CloudRepositoryChooser: () => null }));

vi.mock("../cloud-behavior-settings", () => ({ CloudBehaviorSettings: ({ part }: { part: string }) => `behavior-${part}` }));

import { CloudRepositoryPanel, type CloudRepositoryTab } from "../cloud-repository-panel";

function build(patch: Partial<CloudV2Build> = {}): CloudV2Build {
  return {
    id: "00000000-0000-4000-8000-000000000005", organizationId: "11111111-1111-4111-8111-111111111111", version: 5,
    recipe: { repositories: [{ repository: "fixture/repo", commit: "a".repeat(40), branch: "main" }] },
    state: "succeeded", snapshotId: null, errorCode: null, createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), ...patch,
  };
}
const render = (tab: CloudRepositoryTab, repository = "fixture/repo") => renderToStaticMarkup(createElement(CloudRepositoryPanel,
  { repository, tab, onTabChange: () => {}, onOpenComputer: () => {} }));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

beforeEach(() => {
  state.role = "owner";
  const builds = [build()];
  state.data = { activeBuildId: builds[0]!.id, snapshotName: "zeros-alpha-x-v5", builds,
    recipe: { repositories: [{ repository: "fixture/repo", setup: "pnpm install", setupScript: "scripts/bootstrap.sh" }] }, recipeRevision: 3 };
});

describe("Cloud Computer repository settings", () => {
  it("offers Git, Actions and Environment with the live branch as the Git hint", () => {
    const html = render("git");
    expect(text(html)).toMatch(/Git Actions Environment/);
    expect(text(html)).not.toMatch(/Files|Paths/);
    expect(html).toContain('placeholder="Branch or tag (default: main)"');
    // The build branch is where new workspaces start: one field for that choice.
    expect(text(html)).toContain("Start from New workspaces start from this branch. Changes apply after the next build.");
  });

  it("keeps the branch field in its padded row while loading, building and ready", () => {
    const field = () => /<div class="([^"]*)"><input[^>]*aria-label="fixture\/repo branch"[^>]*>/.exec(render("git"));
    const ready = field();
    expect(ready?.[1]).toContain("py-3");
    expect(ready?.[0]).not.toContain("disabled=");

    state.data = { ...state.data!, builds: [build({ state: "building" }), ...state.data!.builds] };
    const building = field();
    expect(building?.[1]).toBe(ready?.[1]);
    expect(building?.[0]).toContain("disabled=");

    state.data = undefined;
    const loading = field();
    expect(loading?.[1]).toBe(ready?.[1]);
    expect(loading?.[0]).toContain("disabled=");
  });

  it("keeps the setup command and workspace script on Environment", () => {
    const html = render("environment");
    expect(html).toContain('aria-label="fixture/repo workspace setup script"');
    expect(html).toContain('value="scripts/bootstrap.sh"');
    expect(text(html)).toContain("Build validation command (e.g. pnpm install). Workspaces use the selected script below.");
    expect(text(html)).toContain("Tracked Bash script, relative to the repository");
  });

  it("distinguishes the project build from a fresh checkout with ready copies", () => {
    state.data = { ...state.data!, readyCopies: true, recipe: { repositories: [{ repository: "fixture/repo", setup: "pnpm install" }] } };
    expect(text(render("environment"))).toContain("Runs when the project is built and when a new workspace starts without a project build.");
  });

  it("describes the workspace script as a fresh-checkout fallback with ready copies", () => {
    state.data = { ...state.data!, readyCopies: true };
    const html = render("environment");
    expect(html).toContain('value="scripts/bootstrap.sh"');
    expect(text(html)).toContain("Build validation command (e.g. pnpm install). New workspaces without a project build use the selected script below.");
    expect(text(html)).toContain("Runs once on each new disk that starts without a project build, after environment files are ready.");
  });

  it("explains a repository that left the Cloud Computer", () => {
    expect(text(render("git", "fixture/other"))).toContain("This repository is no longer on the Cloud Computer.");
  });

  it("keeps repository settings to owners and admins", () => {
    state.role = "member";
    const html = text(render("environment"));
    expect(html).toContain("Only owners and admins manage it.");
    expect(html).not.toContain("workspace setup script");
  });
});
