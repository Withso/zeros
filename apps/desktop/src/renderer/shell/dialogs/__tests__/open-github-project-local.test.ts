// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const organization = {
  id: "11111111-1111-4111-8111-111111111111", slug: "withso", name: "Withso", logo: null, role: "member",
  isPersonal: false, defaultTeamId: null,
  workspaceCapabilities: { local: false, cloud: true },
  teamCapabilities: { multiple: false, canCreate: false },
};
vi.mock("../../../features/team/team-store", async (original) => ({
  ...(await original<typeof import("../../../features/team/team-store")>()),
  useActiveOrganization: () => organization,
  getActiveOrganizationSnapshot: () => organization,
  useTeams: () => ({ me: { user: { id: "member" } } }),
}));
vi.mock("../../../features/team/cloud-workspace-pause", () => ({ useOrganizationCloudPaused: () => false }));
const createWorkspace = vi.hoisted(() => vi.fn(() => new Promise(() => {})));
vi.mock("../../../platform/cloud-workspaces", async (original) => ({
  ...(await original<typeof import("../../../platform/cloud-workspaces")>()),
  createCloudWorkspaceDocument: createWorkspace,
}));
vi.mock("../../dispatcher/cloud-create", () => ({
  useCloudCreateAvailability: () => ({ reason: null, warm: () => {} }),
}));
vi.mock("../../../features/settings/cloud-computer-v2-create-gate", () => ({
  useCloudComputerV2CreateGate: () => ({ reason: "Build the Cloud Computer first.", required: true, repositories: [], warm: () => {} }),
  CloudComputerV2CreateNotice: () => null,
}));
vi.mock("../../../features/settings/cloud-repository-picker", () => ({
  CloudRepositoryPicker: ({ onChange }: { onChange: (repositories: unknown[], fixtureOnly?: boolean) => void }) =>
    createElement("button", { onClick: () => onChange([{
      id: "73", owner: "zeros-dev-tester-1", name: "zd-fixture-1", private: true,
    }], true) }, "Select assigned fixture"),
}));
const inspectFolder = vi.hoisted(() => vi.fn(async () => ({ isRepo: false })));
vi.mock("../../../platform/git", async (original) => ({
  ...(await original<typeof import("../../../platform/git")>()),
  workspaceInspectFolder: inspectFolder,
}));

import { setSetting } from "../../../platform/settings";
import { OpenGithubProjectDialog } from "../open-github-project";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
  localStorage.clear();
});

const render = (local: boolean) =>
  act(() => {
    root.render(createElement(TooltipProvider, null,
      createElement(OpenGithubProjectDialog, { open: true, onOpenChange: () => {}, local })));
  });

describe("Open GitHub project from Create's This Mac side", () => {
  it("clones onto this Mac under an organization", () => {
    render(true);
    expect(document.body.textContent).toContain("Clone a remote repository onto this Mac.");
    expect(document.body.textContent).not.toContain("Create a cloud workspace in Withso");
  });

  it("keeps the organization's cloud flow otherwise", () => {
    render(false);
    expect(document.body.textContent).toContain("Create a cloud workspace in Withso");
  });

  it("fills in the last parent folder on this Mac only", () => {
    setSetting("project-parent-folder-v1", "/code");
    render(false);
    expect(document.getElementById("og-parent")).toBeNull();
    expect(inspectFolder).not.toHaveBeenCalled();
    render(true);
    expect((document.getElementById("og-parent") as HTMLInputElement).value).toBe("/code");
  });

  it("creates a Cloud workspace from an assigned fixture without a Cloud Computer", () => {
    render(false);
    const button = (label: string) => [...document.querySelectorAll("button")].find(item => item.textContent?.includes(label))!;
    expect(button("Create workspace").disabled).toBe(true);
    act(() => button("Select assigned fixture").click());
    expect(button("Create workspace").disabled).toBe(false);
    act(() => button("Create workspace").click());
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      organizationId: organization.id, repository: { owner: "zeros-dev-tester-1", name: "zd-fixture-1" },
    }));
  });
});
